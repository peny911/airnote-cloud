import argon2 from 'argon2';
import {
  PBKDF2_PREFIX,
  type PasswordHasher,
  SALTED_SHA256_PREFIX,
  verifyPbkdf2,
  verifySaltedSha256,
} from './password.js';

/**
 * Node / Docker 侧密码哈希：新哈希一律 Argon2id；
 * verify 同时识别 $argon2id$、$pbkdf2-sha256$、$sha256-salted$，
 * 保证 Cloudflare 实例导出的 .airnote 备份还原到 NAS 后原密码与恢复码仍可用。
 * （本文件依赖原生 argon2 模块，严禁进入 Worker bundle。）
 */
const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB (OWASP recommended minimum for Argon2id)
  timeCost: 2,
  parallelism: 1,
};

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    if (hash.startsWith(PBKDF2_PREFIX)) return await verifyPbkdf2(hash, plain);
    if (hash.startsWith(SALTED_SHA256_PREFIX)) return await verifySaltedSha256(hash, plain);
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export class Argon2PasswordHasher implements PasswordHasher {
  hash(plain: string): Promise<string> {
    return hashPassword(plain);
  }

  verify(hash: string, plain: string): Promise<boolean> {
    return verifyPassword(hash, plain);
  }

  /** Cloudflare 导出的 PBKDF2 哈希还原到 NAS 后，登录成功即升级为 Argon2id */
  needsRehash(hash: string): boolean {
    return !hash.startsWith('$argon2id$');
  }

  hashRecoveryCode(normalized: string): Promise<string> {
    return hashPassword(normalized);
  }

  verifyRecoveryCode(storedHash: string, normalized: string): Promise<boolean> {
    return verifyPassword(storedHash, normalized);
  }
}
