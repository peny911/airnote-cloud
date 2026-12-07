import type { SqlDb } from '../db/types.js';
import { type BlobStorage, normalizeOwnedStoragePath, safeUserSegment } from '../storage/types.js';

export const ATTACHMENT_CHUNK_SIZE = 1024 * 1024; // 1 MiB，远低于 DO SQLite 单行 8 MB 上限
/** 每次 IN (...) 最多 80 个路径，加上 user_id 共 81 个参数，低于 DO 100 个绑定参数上限 */
export const DELETE_BATCH_SIZE = 80;

export const ATTACHMENT_CHUNKS_SQL = `
CREATE TABLE IF NOT EXISTS attachment_chunks (
  user_id TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (storage_path, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_attachment_chunks_user ON attachment_chunks(user_id);
`;

function toBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Unexpected attachment chunk type');
}

/**
 * 默认（免绑卡）附件存储：把附件按 1 MiB 分块写入 DO 自身的 SQLite。
 * 所有读写删均强制 `AND user_id = ?`，跨用户访问视为不存在。
 */
export class DoSqliteBlobStorage implements BlobStorage {
  constructor(private readonly db: SqlDb) {
    db.exec(ATTACHMENT_CHUNKS_SQL);
  }

  async put(userId: string, storagePath: string, bytes: Uint8Array): Promise<void> {
    const path = normalizeOwnedStoragePath(userId, storagePath);
    if (!path) throw new Error('Invalid attachment storage path');
    const owner = safeUserSegment(userId);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM attachment_chunks WHERE storage_path = ? AND user_id = ?').run(path, owner);
      const insert = this.db.prepare(
        'INSERT INTO attachment_chunks (user_id, storage_path, chunk_index, data) VALUES (?, ?, ?, ?)',
      );
      const total = Math.max(1, Math.ceil(bytes.byteLength / ATTACHMENT_CHUNK_SIZE));
      for (let i = 0; i < total; i += 1) {
        insert.run(owner, path, i, bytes.subarray(i * ATTACHMENT_CHUNK_SIZE, (i + 1) * ATTACHMENT_CHUNK_SIZE));
      }
    });
  }

  async get(userId: string, storagePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const path = normalizeOwnedStoragePath(userId, storagePath);
    if (!path) return null;
    const rows = this.db
      .prepare(
        'SELECT data FROM attachment_chunks WHERE storage_path = ? AND user_id = ? ORDER BY chunk_index ASC',
      )
      .all(path, safeUserSegment(userId));
    if (rows.length === 0) return null;
    const chunks = rows.map((r) => toBytes(r.data));
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async delete(userId: string, storagePath: string): Promise<void> {
    await this.deleteMany(userId, [storagePath]);
  }

  async deleteMany(userId: string, storagePaths: string[]): Promise<void> {
    const owner = safeUserSegment(userId);
    const paths = storagePaths
      .map((p) => normalizeOwnedStoragePath(userId, p))
      .filter((p): p is string => p !== null);
    for (let i = 0; i < paths.length; i += DELETE_BATCH_SIZE) {
      const batch = paths.slice(i, i + DELETE_BATCH_SIZE);
      this.db
        .prepare(
          `DELETE FROM attachment_chunks WHERE user_id = ? AND storage_path IN (${batch.map(() => '?').join(', ')})`,
        )
        .run(owner, ...batch);
    }
  }

  async deleteUserAll(userId: string): Promise<void> {
    const owner = safeUserSegment(userId);
    if (!owner) return;
    this.db.prepare('DELETE FROM attachment_chunks WHERE user_id = ?').run(owner);
  }

  async clearAll(): Promise<void> {
    this.db.prepare('DELETE FROM attachment_chunks').run();
  }
}
