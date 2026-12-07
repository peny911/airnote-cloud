import { argon2id } from '@noble/hashes/argon2';

/**
 * 纯 JS 的 $argon2id$ 验签（Cloudflare Workers 不允许运行时编译 WASM，hash-wasm 不可用）。
 * 仅用于验证从 NAS/Docker 备份导入的旧哈希，验证成功后由登录路由透明改存为 PBKDF2。
 * 本机实测 m=19456,t=2 约 200 ms CPU；若免费版 DO CPU 预算不足会抛错，调用方按“验证失败”处理。
 */
export async function verifyArgon2idPortable(encoded: string, plain: string): Promise<boolean> {
  // $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>   （PHC 字符串，base64 无填充）
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
  const version = /^v=(\d+)$/.exec(parts[2]);
  if (!version || Number(version[1]) !== 19) return false;
  const params = Object.fromEntries(
    parts[3].split(',').map((kv) => {
      const [k, v] = kv.split('=');
      return [k, Number(v)];
    }),
  ) as Record<string, number>;
  const { m, t, p } = params;
  // 参数护栏：拒绝异常大的内存/迭代，避免被构造的哈希拖垮 DO
  if (!Number.isInteger(m) || !Number.isInteger(t) || !Number.isInteger(p)) return false;
  if (m < 8 || m > 65536 || t < 1 || t > 10 || p < 1 || p > 4) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (salt.length < 8 || expected.length < 16 || expected.length > 64) return false;
  const actual = argon2id(new TextEncoder().encode(plain), new Uint8Array(salt), {
    m,
    t,
    p,
    dkLen: expected.length,
  });
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= actual[i] ^ expected[i];
  return diff === 0;
}
