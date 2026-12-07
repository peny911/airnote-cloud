import nodeCrypto from 'node:crypto';

/**
 * 运行时无关的密码 / 恢复码哈希接口（注入 AppDeps.passwordHasher）。
 * - Node / Docker：Argon2PasswordHasher（security/password-argon2.ts）
 * - Cloudflare Workers：Pbkdf2PasswordHasher（本文件，纯 Web Crypto，零原生依赖）
 *
 * 跨端统一编码（两端必须一字不差）：
 *   $pbkdf2-sha256$i=<iterations>$<saltBase64Url>$<derivedKeyBase64Url>
 *   $sha256-salted$<saltBase64Url>$<sha256Base64Url>      （仅恢复码轻量模式）
 * 两端 verify 均按前缀分发，保证 .airnote 备份跨运行时导入后仍可用原密码登录。
 */
export interface PasswordHasher {
  hash(plain: string): Promise<string>;
  verify(hash: string, plain: string): Promise<boolean>;
  hashRecoveryCode(normalized: string): Promise<string>;
  verifyRecoveryCode(storedHash: string, normalized: string): Promise<boolean>;
  /** 登录成功后是否应把该哈希透明升级为当前首选格式（rehash-on-login） */
  needsRehash?(hash: string): boolean;
}

/** Cloudflare workerd 对 Web Crypto PBKDF2 的硬上限，超过会在线上抛 NotSupportedError。 */
export const PBKDF2_MAX_ITERATIONS = 100_000;
export const PBKDF2_PREFIX = '$pbkdf2-sha256$';
export const SALTED_SHA256_PREFIX = '$sha256-salted$';
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_KEY_BYTES = 32;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2Sha256(
  plain: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  keyBytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(plain),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    keyBytes * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPbkdf2(plain: string, iterations = PBKDF2_MAX_ITERATIONS): Promise<string> {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_MAX_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be within 1..${PBKDF2_MAX_ITERATIONS}`);
  }
  const salt = new Uint8Array(nodeCrypto.randomBytes(PBKDF2_SALT_BYTES));
  const dk = await pbkdf2Sha256(plain, salt, iterations, PBKDF2_KEY_BYTES);
  return `${PBKDF2_PREFIX}i=${iterations}$${toBase64Url(salt)}$${toBase64Url(dk)}`;
}

export async function verifyPbkdf2(stored: string, plain: string): Promise<boolean> {
  if (!stored.startsWith(PBKDF2_PREFIX)) return false;
  const parts = stored.slice(PBKDF2_PREFIX.length).split('$');
  if (parts.length !== 3) return false;
  const iterMatch = /^i=(\d{1,7})$/.exec(parts[0]);
  const iterations = iterMatch ? Number(iterMatch[1]) : NaN;
  // 超过 workerd 上限的哈希在 Workers 上无法验证，统一视为无效（两端行为一致）
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_MAX_ITERATIONS) return false;
  const salt = fromBase64Url(parts[1]);
  const expected = fromBase64Url(parts[2]);
  if (!salt || !expected || expected.length < 16) return false;
  try {
    const actual = await pbkdf2Sha256(plain, salt, iterations, expected.length);
    return constantTimeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** 恢复码轻量哈希（Durable Object CPU 预算不足时经 RECOVERY_CODE_HASH=sha256 启用；恢复码为高熵随机串且受失败锁定保护）。 */
export async function hashSaltedSha256(normalized: string): Promise<string> {
  const salt = nodeCrypto.randomBytes(PBKDF2_SALT_BYTES);
  const digest = nodeCrypto.createHash('sha256').update(salt).update(normalized, 'utf8').digest();
  return `${SALTED_SHA256_PREFIX}${toBase64Url(salt)}$${toBase64Url(digest)}`;
}

export async function verifySaltedSha256(stored: string, normalized: string): Promise<boolean> {
  if (!stored.startsWith(SALTED_SHA256_PREFIX)) return false;
  const parts = stored.slice(SALTED_SHA256_PREFIX.length).split('$');
  if (parts.length !== 2) return false;
  const salt = fromBase64Url(parts[0]);
  const expected = fromBase64Url(parts[1]);
  if (!salt || !expected) return false;
  const digest = nodeCrypto.createHash('sha256').update(salt).update(normalized, 'utf8').digest();
  return constantTimeEqual(new Uint8Array(digest), expected);
}

export interface Pbkdf2HasherOptions {
  iterations?: number;
  /** true 时恢复码使用 $sha256-salted$（对应 Workers 环境变量 RECOVERY_CODE_HASH=sha256） */
  lightweightRecoveryCodes?: boolean;
  /**
   * 可选：验证非 PBKDF2 格式的旧哈希（如 NAS 导入的 $argon2id$，由纯 JS argon2 实现提供）。
   * 未提供时此类哈希一律验证失败。
   */
  legacyVerify?: (hash: string, plain: string) => Promise<boolean>;
}

/** Cloudflare Workers 侧实现：PBKDF2-SHA256（≤ 100,000 次迭代）。 */
export class Pbkdf2PasswordHasher implements PasswordHasher {
  private readonly iterations: number;

  constructor(private readonly options: Pbkdf2HasherOptions = {}) {
    this.iterations = options.iterations ?? PBKDF2_MAX_ITERATIONS;
    if (this.iterations > PBKDF2_MAX_ITERATIONS) {
      throw new Error(`PBKDF2 iterations must not exceed ${PBKDF2_MAX_ITERATIONS}`);
    }
  }

  hash(plain: string): Promise<string> {
    return hashPbkdf2(plain, this.iterations);
  }

  async verify(hash: string, plain: string): Promise<boolean> {
    if (hash.startsWith(PBKDF2_PREFIX)) return verifyPbkdf2(hash, plain);
    if (hash.startsWith(SALTED_SHA256_PREFIX)) return verifySaltedSha256(hash, plain);
    if (this.options.legacyVerify) {
      try {
        return await this.options.legacyVerify(hash, plain);
      } catch {
        return false;
      }
    }
    return false;
  }

  needsRehash(hash: string): boolean {
    if (!hash.startsWith(PBKDF2_PREFIX)) return true;
    const iterMatch = /^\$pbkdf2-sha256\$i=(\d+)\$/.exec(hash);
    return !iterMatch || Number(iterMatch[1]) < this.iterations;
  }

  hashRecoveryCode(normalized: string): Promise<string> {
    return this.options.lightweightRecoveryCodes ? hashSaltedSha256(normalized) : this.hash(normalized);
  }

  verifyRecoveryCode(storedHash: string, normalized: string): Promise<boolean> {
    return this.verify(storedHash, normalized);
  }
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_+=?';
const ALL_CHARS = UPPER + LOWER + DIGITS + SYMBOLS;

function randomChar(alphabet: string): string {
  return alphabet[nodeCrypto.randomInt(0, alphabet.length)];
}

/**
 * 生成高强度一次性初始密码（至少包含大小写、数字与符号，剔除易混淆字符 0/O/1/l/I）。
 */
export function generateTemporaryPassword(length = 16): string {
  const chars: string[] = [
    randomChar(UPPER),
    randomChar(UPPER),
    randomChar(LOWER),
    randomChar(LOWER),
    randomChar(DIGITS),
    randomChar(DIGITS),
    randomChar(SYMBOLS),
    randomChar(SYMBOLS),
  ];

  while (chars.length < length) {
    chars.push(randomChar(ALL_CHARS));
  }

  // Fisher-Yates shuffle with cryptographic randomness
  for (let i = chars.length - 1; i > 0; i--) {
    const j = nodeCrypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join('');
}
