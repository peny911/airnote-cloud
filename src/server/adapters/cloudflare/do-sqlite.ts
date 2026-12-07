import { type SqlDb, type SqlRow, type SqlStatement, normalizeParams } from '../db/types.js';

/**
 * Durable Object `ctx.storage.sql` 适配器。
 *
 * - DO SQLite 禁止 BEGIN/COMMIT/ROLLBACK/SAVEPOINT，事务统一走 `transactionSync`
 *   （可嵌套：内层抛错被外层捕获时只回滚内层写入）。
 * - `run().changes` 取自 `SELECT changes()`，而不是 cursor.rowsWritten：
 *   后者是计费口径，会把索引写入也计算在内，导致 `changes === 1` 之类的判断失真。
 */
export class DoSqliteDb implements SqlDb {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
  }

  prepare(query: string): SqlStatement {
    const exec = (params: unknown[]) =>
      this.sql.exec(query, ...(normalizeParams(params) as SqlStorageValue[]));
    return {
      get: (...params) => {
        const rows = exec(params).toArray();
        return rows[0] as SqlRow | undefined;
      },
      all: (...params) => exec(params).toArray() as SqlRow[],
      run: (...params) => {
        exec(params).toArray();
        const row = this.sql.exec('SELECT changes() AS c').one() as { c: number };
        return { changes: Number(row.c) };
      },
    };
  }

  exec(query: string): void {
    this.sql.exec(query).toArray();
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(() => {
      const result = fn();
      if (result instanceof Promise) {
        throw new Error('db.transaction() callback must be synchronous');
      }
      return result;
    });
  }

  get databaseSize(): number {
    return this.sql.databaseSize;
  }
}
