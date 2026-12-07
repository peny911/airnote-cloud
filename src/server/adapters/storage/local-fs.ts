import fs from 'node:fs';
import path from 'node:path';
import { type BlobStorage, normalizeOwnedStoragePath, safeUserSegment } from './types.js';

/**
 * Node / Docker 本地磁盘附件存储：data/uploads/<user_id>/<id><ext>，文件权限 0600。
 */
export class LocalFsBlobStorage implements BlobStorage {
  private readonly root: string;

  constructor(uploadsDir: string) {
    this.root = path.resolve(uploadsDir);
  }

  private resolveOwned(userId: string, storagePath: string): string | null {
    const normalized = normalizeOwnedStoragePath(userId, storagePath);
    if (!normalized) return null;
    const userDir = path.resolve(this.root, safeUserSegment(userId));
    const full = path.resolve(this.root, ...normalized.split('/'));
    return full.startsWith(`${userDir}${path.sep}`) ? full : null;
  }

  async put(userId: string, storagePath: string, bytes: Uint8Array): Promise<void> {
    const full = this.resolveOwned(userId, storagePath);
    if (!full) throw new Error('Invalid attachment storage path');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes, { mode: 0o600 });
  }

  async get(userId: string, storagePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const full = this.resolveOwned(userId, storagePath);
    if (!full) return null;
    try {
      const buf = fs.readFileSync(full);
      return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
    } catch {
      return null;
    }
  }

  async delete(userId: string, storagePath: string): Promise<void> {
    const full = this.resolveOwned(userId, storagePath);
    if (!full) return;
    try {
      fs.unlinkSync(full);
    } catch {
      // 已被删除或不存在
    }
  }

  async deleteMany(userId: string, storagePaths: string[]): Promise<void> {
    for (const p of storagePaths) {
      await this.delete(userId, p);
    }
  }

  async deleteUserAll(userId: string): Promise<void> {
    const segment = safeUserSegment(userId);
    if (!segment) return;
    const userDir = path.resolve(this.root, segment);
    if (!userDir.startsWith(`${this.root}${path.sep}`)) return;
    try {
      fs.rmSync(userDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  async clearAll(): Promise<void> {
    try {
      fs.mkdirSync(this.root, { recursive: true });
      for (const entry of fs.readdirSync(this.root)) {
        fs.rmSync(path.join(this.root, entry), { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
}
