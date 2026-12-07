import type { AppConfig } from '../../config.js';
import type { WorkerEnv } from './env.js';

/** 由 Worker 环境变量与已解析的主密钥组装 AppConfig（不依赖 node:fs / process.env）。 */
export function buildWorkerConfig(env: WorkerEnv, masterKey: Buffer): AppConfig {
  const nodeEnv = env.NODE_ENV ?? 'production';
  const ttl = Number(env.SESSION_TTL_DAYS ?? 14);
  const cookieSecure =
    env.COOKIE_SECURE === 'false' ? false : env.COOKIE_SECURE === 'auto' ? 'auto' : true;
  const maxMb = Number(env.MAX_BACKUP_ATTACHMENT_MB ?? 30);
  return {
    port: 0,
    host: '',
    nodeEnv,
    isProduction: nodeEnv === 'production',
    dbPath: 'durable-object',
    uploadsDir: '',
    masterKey,
    sessionTtlDays: Number.isFinite(ttl) && ttl > 0 ? ttl : 14,
    cookieSecure,
    trustProxy: env.TRUST_PROXY !== 'false',
    desktopDownloadUrl: env.DESKTOP_DOWNLOAD_URL?.trim() || null,
    desktopReleasePath: '',
    maxBackupAttachmentBytes: Number.isFinite(maxMb) && maxMb > 0 ? maxMb * 1024 * 1024 : 30 * 1024 * 1024,
  };
}
