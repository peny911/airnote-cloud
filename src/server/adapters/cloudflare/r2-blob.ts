import { type BlobStorage, normalizeOwnedStoragePath, safeUserSegment } from '../storage/types.js';

const PREFIX = 'uploads/';

/**
 * 可选 R2 附件存储：绑定 env.UPLOADS 后自动启用（需开通 R2，免费 10 GB）。
 * 对象键为 `uploads/<userId>/<fileName>`，读写前强制校验归属。
 */
export class R2BlobStorage implements BlobStorage {
  constructor(private readonly bucket: R2Bucket) {}

  private key(userId: string, storagePath: string): string | null {
    const path = normalizeOwnedStoragePath(userId, storagePath);
    return path ? `${PREFIX}${path}` : null;
  }

  async put(userId: string, storagePath: string, bytes: Uint8Array): Promise<void> {
    const key = this.key(userId, storagePath);
    if (!key) throw new Error('Invalid attachment storage path');
    await this.bucket.put(key, bytes);
  }

  async get(userId: string, storagePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const key = this.key(userId, storagePath);
    if (!key) return null;
    const obj = await this.bucket.get(key);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  async delete(userId: string, storagePath: string): Promise<void> {
    const key = this.key(userId, storagePath);
    if (key) await this.bucket.delete(key);
  }

  async deleteMany(userId: string, storagePaths: string[]): Promise<void> {
    const keys = storagePaths.map((p) => this.key(userId, p)).filter((k): k is string => k !== null);
    for (let i = 0; i < keys.length; i += 1000) {
      await this.bucket.delete(keys.slice(i, i + 1000));
    }
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix, cursor });
      if (listed.objects.length > 0) await this.bucket.delete(listed.objects.map((o) => o.key));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  async deleteUserAll(userId: string): Promise<void> {
    const owner = safeUserSegment(userId);
    if (owner) await this.deletePrefix(`${PREFIX}${owner}/`);
  }

  async clearAll(): Promise<void> {
    await this.deletePrefix(PREFIX);
  }
}
