import type { SqlDb } from '../adapters/db/types.js';

/**
 * 共享数据库 Schema 与有序迁移框架（Node 与 Cloudflare DO 共用，禁止引入任何 node:* 依赖）。
 *
 * 版本号保存在 `_system_meta.schema_version`（不依赖 PRAGMA user_version，DO 环境同样可用）。
 * 新增列/表时只能在 MIGRATIONS 末尾追加新版本，已发布的迁移不得修改。
 *
 * `_system_meta` 保留键：schema_version、auto_master_key、master_key_fingerprint。
 * 全量备份导入只清空业务表，**严禁**清空 `_system_meta`。
 */

export const SCHEMA_SQL = `
-- 1. 用户表
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')) DEFAULT 'user',
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')) DEFAULT 'active',
  totp_secret_enc TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);

-- 2. 会话表（支持即时踢出）
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  ip_address TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 3. 2FA 一次性备用恢复码
CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER
);

-- 3b. 短期认证挑战令牌（登录 2FA 挑战与 2FA 绑定临时会话）
CREATE TABLE IF NOT EXISTS auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('login_2fa', 'totp_setup')),
  token_hash TEXT NOT NULL UNIQUE,
  payload_enc TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

-- 4. 笔记本表
CREATE TABLE IF NOT EXISTS notebooks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '📓',
  color TEXT NOT NULL DEFAULT '#6366F1',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 5. 分区表
CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6366F1',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 6. 页面表（支持子页面与加密扩展版本位）
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  parent_page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[]}',
  content_text TEXT NOT NULL DEFAULT '',
  encryption_ver INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 7. 附件表
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 8. 安全审计日志
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_info TEXT,
  ip_address TEXT,
  created_at INTEGER NOT NULL
);

-- 9. 全文检索虚拟表（FTS5）
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  page_id UNINDEXED,
  user_id UNINDEXED,
  title,
  content_text,
  tokenize = 'unicode61'
);

-- 核心索引
CREATE INDEX IF NOT EXISTS idx_notebooks_user ON notebooks(user_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sections_user_nb ON sections(user_id, notebook_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_pages_user_sec ON pages(user_id, section_id, is_deleted, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_user ON auth_challenges(user_id, kind);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
`;

export const SYSTEM_META_SQL = `
CREATE TABLE IF NOT EXISTS _system_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface SchemaMigration {
  version: number;
  name: string;
  up: (db: SqlDb) => void;
}

export const MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    name: 'baseline schema (v0.3.0)',
    // 幂等：已有 v0.3.0 数据库首次升级时同样安全执行
    up: (db) => db.exec(SCHEMA_SQL),
  },
];

export function getSystemMeta(db: SqlDb, key: string): string | null {
  const row = db.prepare('SELECT value FROM _system_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSystemMeta(db: SqlDb, key: string, value: string): void {
  db.prepare(
    `INSERT INTO _system_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function getSchemaVersion(db: SqlDb): number {
  const raw = getSystemMeta(db, 'schema_version');
  const parsed = raw === null ? 0 : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 依次执行尚未应用的迁移；每个版本在独立事务中执行并写入 schema_version。
 * 若数据库版本高于当前代码已知的最高版本（例如回滚到旧版本代码），直接拒绝启动，避免旧代码写坏新结构。
 */
export function runSchemaMigrations(db: SqlDb, migrations: SchemaMigration[] = MIGRATIONS): number {
  db.exec(SYSTEM_META_SQL);
  const current = getSchemaVersion(db);
  const latest = migrations.reduce((max, m) => Math.max(max, m.version), 0);
  if (current > latest) {
    throw new Error(
      `数据库结构版本 (${current}) 高于当前程序支持的版本 (${latest})，请升级 AirNote 后再启动。`,
    );
  }
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      migration.up(db);
      setSystemMeta(db, 'schema_version', String(migration.version));
    });
  }
  return getSchemaVersion(db);
}

export function purgeExpiredAuthState(db: SqlDb, now = Date.now()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('DELETE FROM auth_challenges WHERE expires_at <= ? OR consumed_at IS NOT NULL').run(now);
}
