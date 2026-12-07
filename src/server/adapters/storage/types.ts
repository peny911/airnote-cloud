import { basenameLite } from '../../util/path-lite.js';

/**
 * 附件二进制存储接口（Node 本地磁盘 / Cloudflare DO SQLite 分块 / R2）。
 *
 * 安全约束：storagePath 统一为 `<safeUserId>/<fileName>`，所有实现必须校验
 * storagePath 的首段等于 safeUserSegment(userId)，否则视为不存在（跨用户访问一律 404）。
 */
export interface BlobStorage {
  put(userId: string, storagePath: string, bytes: Uint8Array): Promise<void>;
  get(userId: string, storagePath: string): Promise<Uint8Array<ArrayBuffer> | null>;
  delete(userId: string, storagePath: string): Promise<void>;
  deleteMany(userId: string, storagePaths: string[]): Promise<void>;
  deleteUserAll(userId: string): Promise<void>;
  clearAll(): Promise<void>;
}

export function safeUserSegment(userId: string): string {
  return basenameLite(userId);
}

export function buildStoragePath(userId: string, fileName: string): string {
  return `${safeUserSegment(userId)}/${basenameLite(fileName)}`;
}

/** 规范化 storagePath；包含 `.`/`..`、段数不足或首段不属于该用户时返回 null。 */
export function normalizeOwnedStoragePath(userId: string, storagePath: string): string | null {
  const segments = storagePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 2 || segments.some((s) => s === '.' || s === '..')) return null;
  const owner = safeUserSegment(userId);
  if (!owner || segments[0] !== owner) return null;
  return segments.join('/');
}

/** 从 storagePath 提取所属用户段（用于备份导入时按文件归属写入）。 */
export function storagePathOwner(storagePath: string): string | null {
  const segments = storagePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 2 || segments.some((s) => s === '.' || s === '..')) return null;
  return segments[0];
}
