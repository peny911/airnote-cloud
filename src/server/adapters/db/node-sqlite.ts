import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { type SqlDb, type SqlRow, type SqlStatement, normalizeParams } from './types.js';

/**
 * `node:sqlite` 适配器：
 * - 最外层事务使用 `BEGIN IMMEDIATE`（尽早拿写锁，保持首次初始化等场景的原子性）；
 * - 嵌套事务使用 SAVEPOINT，与 DO `transactionSync` 嵌套时“只回滚内层”的语义一致。
 */
export class NodeSqliteDb implements SqlDb {
  private txDepth = 0;

  constructor(readonly raw: DatabaseSync) {}

  static open(dbPath: string): NodeSqliteDb {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    return new NodeSqliteDb(new DatabaseSync(dbPath));
  }

  prepare(sql: string): SqlStatement {
    const stmt = this.raw.prepare(sql);
    const bind = (params: unknown[]) => normalizeParams(params) as SQLInputValue[];
    return {
      get: (...params) => stmt.get(...bind(params)) as SqlRow | undefined,
      all: (...params) => stmt.all(...bind(params)) as SqlRow[],
      run: (...params) => ({ changes: Number(stmt.run(...bind(params)).changes) }),
    };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const savepoint = `airnote_sp_${depth}`;
    this.raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (result instanceof Promise) {
        throw new Error('db.transaction() callback must be synchronous');
      }
      this.raw.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      if (depth === 0) {
        this.raw.exec('ROLLBACK');
      } else {
        this.raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw err;
    } finally {
      this.txDepth = depth;
    }
  }

  close(): void {
    this.raw.close();
  }
}
