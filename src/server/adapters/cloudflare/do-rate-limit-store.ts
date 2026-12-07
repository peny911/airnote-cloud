import type { SqlDb } from '../db/types.js';
import type { RateBucket, RateLimitStore } from '../../security/rate-limit.js';

export const RATE_LIMIT_BUCKETS_SQL = `
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  locked_until INTEGER
);
`;

/** 持久化限流桶：DO 休眠/驱逐/重启后计数不丢失，防止“等休眠”绕过防爆破。 */
export class DoRateLimitStore implements RateLimitStore {
  constructor(private readonly db: SqlDb) {
    db.exec(RATE_LIMIT_BUCKETS_SQL);
  }

  get(key: string): RateBucket | undefined {
    const row = this.db
      .prepare('SELECT failures, window_start, locked_until FROM rate_limit_buckets WHERE key = ?')
      .get(key) as { failures: number; window_start: number; locked_until: number | null } | undefined;
    if (!row) return undefined;
    return { failures: row.failures, windowStart: row.window_start, lockedUntil: row.locked_until };
  }

  set(key: string, bucket: RateBucket): void {
    this.db
      .prepare(
        `INSERT INTO rate_limit_buckets (key, failures, window_start, locked_until) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET failures = excluded.failures,
           window_start = excluded.window_start, locked_until = excluded.locked_until`,
      )
      .run(key, bucket.failures, bucket.windowStart, bucket.lockedUntil);
  }

  delete(key: string): void {
    this.db.prepare('DELETE FROM rate_limit_buckets WHERE key = ?').run(key);
  }

  clear(): void {
    this.db.prepare('DELETE FROM rate_limit_buckets').run();
  }

  purgeExpired(now: number, windowMs: number): void {
    this.db
      .prepare(
        `DELETE FROM rate_limit_buckets
         WHERE (locked_until IS NULL OR locked_until <= ?) AND window_start < ?`,
      )
      .run(now, now - windowMs);
  }
}
