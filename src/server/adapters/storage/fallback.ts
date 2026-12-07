import type { BlobStorage } from './types.js';

/**
 * 主存储 + 只读回退：新附件写入 primary；读取时 primary 未命中则回退 secondary。
 * 用于实例中途绑定 R2：之前存在 DO SQLite 分块中的旧附件仍可读取、删除。
 */
export class FallbackBlobStorage implements BlobStorage {
  constructor(
    private readonly primary: BlobStorage,
    private readonly secondary: BlobStorage,
  ) {}

  put(userId: string, storagePath: string, bytes: Uint8Array): Promise<void> {
    return this.primary.put(userId, storagePath, bytes);
  }

  async get(userId: string, storagePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    return (await this.primary.get(userId, storagePath)) ?? (await this.secondary.get(userId, storagePath));
  }

  async delete(userId: string, storagePath: string): Promise<void> {
    await Promise.all([this.primary.delete(userId, storagePath), this.secondary.delete(userId, storagePath)]);
  }

  async deleteMany(userId: string, storagePaths: string[]): Promise<void> {
    await Promise.all([
      this.primary.deleteMany(userId, storagePaths),
      this.secondary.deleteMany(userId, storagePaths),
    ]);
  }

  async deleteUserAll(userId: string): Promise<void> {
    await Promise.all([this.primary.deleteUserAll(userId), this.secondary.deleteUserAll(userId)]);
  }

  async clearAll(): Promise<void> {
    await Promise.all([this.primary.clearAll(), this.secondary.clearAll()]);
  }
}
