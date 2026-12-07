/**
 * 运行时无关的同步 SQL 接口。
 * Node 侧由 `node:sqlite` 实现（adapters/db/node-sqlite.ts），
 * Cloudflare 侧由 Durable Object `ctx.storage.sql` 实现（adapters/cloudflare/do-sqlite.ts）。
 *
 * 约束：
 * - `exec()` 只用于 DDL / 无参数语句，**严禁**传入 BEGIN / COMMIT / ROLLBACK / SAVEPOINT；
 * - 事务一律使用 `transaction(fn)`，`fn` 必须严格同步（不得 await），可嵌套：
 *   内层抛错且被外层捕获时只回滚内层写入（两端语义一致）。
 */
export interface SqlRunResult {
  changes: number;
}

export type SqlRow = Record<string, unknown>;

export interface SqlStatement {
  get(...params: unknown[]): SqlRow | undefined;
  all(...params: unknown[]): SqlRow[];
  run(...params: unknown[]): SqlRunResult;
}

export interface SqlDb {
  prepare(sql: string): SqlStatement;
  exec(sql: string): void;
  transaction<T>(fn: () => T): T;
}

/** 统一绑定参数：undefined → null（DO 与 node:sqlite 行为保持一致）。 */
export function normalizeParams(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p));
}
