import crypto from 'node:crypto';
import type { SqlDb } from '../db/types.js';
import { getSystemMeta, setSystemMeta } from '../../db/schema.js';

const FINGERPRINT_LABEL = 'airnote-master-key-check-v1';

export class MasterKeyMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasterKeyMismatchError';
  }
}

export function masterKeyFingerprint(key: Buffer): string {
  return crypto.createHmac('sha256', key).update(FINGERPRINT_LABEL).digest('hex');
}

function parseHexKey(hex: string): Buffer {
  const cleaned = hex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new MasterKeyMismatchError('MASTER_KEY 格式不正确：必须是 64 位十六进制字符串（32 字节）。');
  }
  return Buffer.from(cleaned, 'hex');
}

/**
 * 解析 Cloudflare 实例的主密钥（用于加密 2FA 密钥）：
 * - 优先使用 env.MASTER_KEY；缺省或为 "auto" 时自动生成并保存在 _system_meta.auto_master_key；
 * - 首次确定密钥时写入指纹 master_key_fingerprint，之后每次启动校验，
 *   防止中途更换/移除 MASTER_KEY 导致已有 2FA 密钥静默无法解密（不一致即 fail-fast）。
 *
 * 安全边界：自动生成的密钥与密文存放在同一个 DO 中，只能避免明文落盘，不能抵御整库泄露。
 */
export function resolveDoMasterKey(db: SqlDb, envKey: string | undefined): Buffer {
  const storedFingerprint = getSystemMeta(db, 'master_key_fingerprint');
  const autoKeyHex = getSystemMeta(db, 'auto_master_key');
  // 部署向导从 .dev.vars.example 预填 "auto"：与留空等价，表示由实例自动生成主密钥
  const rawEnv = envKey?.trim();
  const trimmedEnv = rawEnv && rawEnv.toLowerCase() !== 'auto' ? rawEnv : undefined;

  let key: Buffer;
  if (trimmedEnv) {
    key = parseHexKey(trimmedEnv);
  } else if (autoKeyHex) {
    key = parseHexKey(autoKeyHex);
  } else if (storedFingerprint) {
    throw new MasterKeyMismatchError(
      '本实例此前使用了 MASTER_KEY 环境变量，但当前未设置。请在 Cloudflare 面板中恢复原来的 MASTER_KEY 后重试。',
    );
  } else {
    key = crypto.randomBytes(32);
    setSystemMeta(db, 'auto_master_key', key.toString('hex'));
  }

  const fingerprint = masterKeyFingerprint(key);
  if (!storedFingerprint) {
    setSystemMeta(db, 'master_key_fingerprint', fingerprint);
  } else if (storedFingerprint !== fingerprint) {
    throw new MasterKeyMismatchError(
      trimmedEnv
        ? '当前 MASTER_KEY 与本实例首次使用的主密钥不一致，已拒绝启动以保护 2FA 数据。请改回原值，或删除该变量以继续使用自动生成的主密钥。'
        : '主密钥指纹校验失败，已拒绝启动以保护 2FA 数据。',
    );
  }
  return key;
}
