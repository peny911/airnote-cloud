import type { AirNoteDurableObject } from '../../worker.js';

/** Cloudflare Worker / Durable Object 环境绑定（与 wrangler.jsonc 保持一致）。 */
export interface WorkerEnv {
  AIRNOTE_DO: DurableObjectNamespace<AirNoteDurableObject>;
  ASSETS: Fetcher;
  /** 可选：绑定后附件改存 R2 */
  UPLOADS?: R2Bucket;
  /** 可选：64 位十六进制主密钥；缺省自动生成并持久化在 DO 中 */
  MASTER_KEY?: string;
  NODE_ENV?: string;
  SESSION_TTL_DAYS?: string;
  COOKIE_SECURE?: string;
  TRUST_PROXY?: string;
  DESKTOP_DOWNLOAD_URL?: string;
  /** 'pbkdf2'（默认，慢哈希）| 'sha256'（免费版 CPU 不足时的轻量模式） */
  RECOVERY_CODE_HASH?: string;
  /** 'on'（默认）| 'off'：是否用纯 JS argon2 验证从 NAS 导入的 $argon2id$ 哈希 */
  LEGACY_ARGON2?: string;
  /** 单次整包 .airnote 导出允许的附件总量（MB），默认 30 */
  MAX_BACKUP_ATTACHMENT_MB?: string;
}
