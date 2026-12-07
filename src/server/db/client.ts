import fs from 'node:fs';
import path from 'node:path';
import { NodeSqliteDb } from '../adapters/db/node-sqlite.js';
import { runSchemaMigrations } from './schema.js';

export { purgeExpiredAuthState, SCHEMA_SQL } from './schema.js';

/**
 * Node / Docker 运行时数据库初始化：WAL + 外键 + busy_timeout，随后执行共享迁移。
 */
export function initDatabase(dbPath: string, uploadsDir?: string): NodeSqliteDb {
  if (uploadsDir) {
    fs.mkdirSync(path.resolve(uploadsDir), { recursive: true });
  }

  const db = NodeSqliteDb.open(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  runSchemaMigrations(db);

  return db;
}
