import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeSqliteDb } from '../src/server/adapters/db/node-sqlite.js';
import { LocalFsBlobStorage } from '../src/server/adapters/storage/local-fs.js';
import {
  buildStoragePath,
  normalizeOwnedStoragePath,
  storagePathOwner,
} from '../src/server/adapters/storage/types.js';
import { initDatabase } from '../src/server/db/client.js';
import { MIGRATIONS, getSchemaVersion, runSchemaMigrations } from '../src/server/db/schema.js';
import { extractClientIp } from '../src/server/middleware/auth.js';
import {
  PBKDF2_MAX_ITERATIONS,
  Pbkdf2PasswordHasher,
  hashPbkdf2,
  verifyPbkdf2,
} from '../src/server/security/password.js';
import { Argon2PasswordHasher } from '../src/server/security/password-argon2.js';
import { DualDimensionRateLimiter, MemoryRateLimitStore } from '../src/server/security/rate-limit.js';
import { SqliteFts5SearchService } from '../src/server/security/search-service.js';
import { createPageSchema, MAX_PAGE_CONTENT_BYTES, utf8ByteLength } from '../src/shared/validators.js';

describe('Phase 7 — Portable runtime adapters (Node side)', () => {
  describe('NodeSqliteDb.transaction', () => {
    let db: NodeSqliteDb;
    beforeEach(() => {
      db = NodeSqliteDb.open(':memory:');
      db.exec('CREATE TABLE t (v TEXT NOT NULL)');
    });
    afterEach(() => db.close());

    const rows = () => (db.prepare('SELECT v FROM t ORDER BY rowid').all() as Array<{ v: string }>).map((r) => r.v);

    it('commits on success and rolls back everything when the outer callback throws', () => {
      db.transaction(() => db.prepare('INSERT INTO t VALUES (?)').run('a'));
      expect(() =>
        db.transaction(() => {
          db.prepare('INSERT INTO t VALUES (?)').run('b');
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(rows()).toEqual(['a']);
    });

    it('rolls back only the inner write when a nested failure is caught (same semantics as DO transactionSync)', () => {
      db.transaction(() => {
        db.prepare('INSERT INTO t VALUES (?)').run('outer');
        try {
          db.transaction(() => {
            db.prepare('INSERT INTO t VALUES (?)').run('inner');
            throw new Error('inner');
          });
        } catch {
          /* swallowed by caller */
        }
      });
      expect(rows()).toEqual(['outer']);
    });

    it('rejects async callbacks and rolls back', () => {
      expect(() =>
        db.transaction(() => {
          db.prepare('INSERT INTO t VALUES (?)').run('x');
          return Promise.resolve(1) as unknown as number;
        }),
      ).toThrow(/synchronous/);
      expect(rows()).toEqual([]);
    });

    it('normalizes undefined bind params to null', () => {
      db.exec('CREATE TABLE n (v TEXT)');
      db.prepare('INSERT INTO n VALUES (?)').run(undefined);
      expect(db.prepare('SELECT v FROM n').get()).toEqual({ v: null });
    });
  });

  describe('schema migrations', () => {
    it('stamps schema_version on a fresh database and is idempotent', () => {
      const db = initDatabase(':memory:');
      const latest = Math.max(...MIGRATIONS.map((m) => m.version));
      expect(getSchemaVersion(db)).toBe(latest);
      expect(runSchemaMigrations(db)).toBe(latest);
      db.close();
    });

    it('upgrades a pre-migration v0.3.0 database without losing data', () => {
      const db = NodeSqliteDb.open(':memory:');
      // 模拟旧库：只有业务表，没有 _system_meta
      MIGRATIONS[0].up(db);
      db.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, status, created_at)
         VALUES ('u1', 'old', 'Old', 'h', 'admin', 'active', 1)`,
      ).run();
      expect(runSchemaMigrations(db)).toBe(1);
      expect(db.prepare('SELECT username FROM users').get()).toEqual({ username: 'old' });
      db.close();
    });

    it('applies new migrations in order and refuses to run on a newer schema', () => {
      const db = initDatabase(':memory:');
      const extra = [
        ...MIGRATIONS,
        { version: 2, name: 'add demo column', up: (d: NodeSqliteDb) => d.exec('ALTER TABLE users ADD COLUMN demo TEXT') },
      ];
      expect(runSchemaMigrations(db, extra as typeof MIGRATIONS)).toBe(2);
      expect(() => runSchemaMigrations(db, MIGRATIONS)).toThrow(/高于当前程序支持的版本/);
      db.close();
    });
  });

  describe('PasswordHasher cross-runtime compatibility', () => {
    it('never exceeds the workerd PBKDF2 iteration cap', async () => {
      expect(PBKDF2_MAX_ITERATIONS).toBeLessThanOrEqual(100_000);
      await expect(hashPbkdf2('x', 100_001)).rejects.toThrow();
      expect(() => new Pbkdf2PasswordHasher({ iterations: 100_001 })).toThrow();
      const tooMany = (await hashPbkdf2('pw', 1000)).replace('i=1000', 'i=100001');
      expect(await verifyPbkdf2(tooMany, 'pw')).toBe(false);
    });

    it('PBKDF2 hashes use the shared encoding and verify on both runtimes', async () => {
      const cf = new Pbkdf2PasswordHasher({ iterations: 1000 });
      const node = new Argon2PasswordHasher();
      const hash = await cf.hash('Correct-Horse-9!');
      expect(hash).toMatch(/^\$pbkdf2-sha256\$i=1000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
      expect(await cf.verify(hash, 'Correct-Horse-9!')).toBe(true);
      expect(await node.verify(hash, 'Correct-Horse-9!')).toBe(true);
      expect(await node.verify(hash, 'wrong')).toBe(false);
    });

    it('Argon2 hashes verify on Node; Workers rejects them unless a legacy verifier is injected', async () => {
      const node = new Argon2PasswordHasher();
      const hash = await node.hash('Pw-123456');
      expect(hash.startsWith('$argon2id$')).toBe(true);
      expect(await node.verify(hash, 'Pw-123456')).toBe(true);
      expect(await new Pbkdf2PasswordHasher().verify(hash, 'Pw-123456')).toBe(false);
      const withLegacy = new Pbkdf2PasswordHasher({ legacyVerify: (h, p) => node.verify(h, p) });
      expect(await withLegacy.verify(hash, 'Pw-123456')).toBe(true);
    });

    it('lightweight recovery codes ($sha256-salted$) verify on both runtimes', async () => {
      const cf = new Pbkdf2PasswordHasher({ lightweightRecoveryCodes: true });
      const stored = await cf.hashRecoveryCode('ABCD2345');
      expect(stored.startsWith('$sha256-salted$')).toBe(true);
      expect(await cf.verifyRecoveryCode(stored, 'ABCD2345')).toBe(true);
      expect(await new Argon2PasswordHasher().verifyRecoveryCode(stored, 'ABCD2345')).toBe(true);
      expect(await cf.verifyRecoveryCode(stored, 'ABCD2346')).toBe(false);
    });
  });

  describe('LocalFsBlobStorage isolation', () => {
    let root: string;
    let storage: LocalFsBlobStorage;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'airnote-p7-blobs-'));
      storage = new LocalFsBlobStorage(root);
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('stores under <userId>/ and refuses cross-user or traversal paths', async () => {
      const p = buildStoragePath('user-a', 'file1.txt');
      expect(p).toBe('user-a/file1.txt');
      await storage.put('user-a', p, new TextEncoder().encode('hello'));
      expect(new TextDecoder().decode((await storage.get('user-a', p))!)).toBe('hello');
      expect(await storage.get('user-b', p)).toBeNull();
      await expect(storage.put('user-b', p, new Uint8Array([1]))).rejects.toThrow();
      expect(normalizeOwnedStoragePath('user-a', 'user-a/../user-b/x')).toBeNull();
      expect(storagePathOwner('user-a\\file1.txt')).toBe('user-a');
      await storage.delete('user-b', p);
      expect(await storage.get('user-a', p)).not.toBeNull();
      await storage.deleteMany('user-a', [p]);
      expect(await storage.get('user-a', p)).toBeNull();
    });

    it('deleteUserAll and clearAll remove blobs', async () => {
      await storage.put('u1', 'u1/a.bin', new Uint8Array([1]));
      await storage.put('u2', 'u2/b.bin', new Uint8Array([2]));
      await storage.deleteUserAll('u1');
      expect(await storage.get('u1', 'u1/a.bin')).toBeNull();
      expect(await storage.get('u2', 'u2/b.bin')).not.toBeNull();
      await storage.clearAll();
      expect(fs.readdirSync(root)).toEqual([]);
    });
  });

  describe('search uses instr() (no 50-byte LIKE limit, no wildcard escaping)', () => {
    it('matches long Chinese phrases and literal % / _ characters', () => {
      const db = initDatabase(':memory:');
      const now = Date.now();
      db.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('u', 'u', 'U', 'h', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO notebooks (id, user_id, name, created_at, updated_at) VALUES ('n', 'u', 'NB', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO sections (id, user_id, notebook_id, name, created_at, updated_at) VALUES ('s', 'u', 'n', 'Sec', ?, ?)`,
      ).run(now, now);
      const longPhrase = '轻盈私密的网络记事本支持多端实时同步与全文检索功能';
      const insertPage = db.prepare(
        `INSERT INTO pages (id, user_id, section_id, title, content_text, created_at, updated_at) VALUES (?, 'u', 's', ?, ?, ?, ?)`,
      );
      insertPage.run('p1', 'T1', `前言 ${longPhrase} 结尾`, now, now);
      insertPage.run('p2', 'Rate 100%_done', 'x', now, now + 1);
      insertPage.run('p3', 'Rate 1000 done', 'x', now, now + 2);
      const svc = new SqliteFts5SearchService(db);
      expect(new TextEncoder().encode(longPhrase).length).toBeGreaterThan(50);
      expect(svc.search('u', longPhrase).map((r) => r.id)).toContain('p1');
      expect(svc.search('u', '100%_').map((r) => r.id)).toEqual(['p2']);
      expect(svc.search('u', 'rate 100%').map((r) => r.id)).toEqual(['p2']);
      db.close();
    });
  });

  describe('page content size limit (UTF-8 bytes)', () => {
    it('counts UTF-8 bytes like TextEncoder', () => {
      for (const s of ['abc', '记事本', '😀a', 'é', '\uD800x']) {
        expect(utf8ByteLength(s)).toBe(new TextEncoder().encode(s).length);
      }
    });

    it('rejects combined contentJson + contentText above 6 MB', () => {
      const big = '记'.repeat(Math.floor(MAX_PAGE_CONTENT_BYTES / 3 / 2) + 10);
      const res = createPageSchema.safeParse({ contentJson: big, contentText: big });
      expect(res.success).toBe(false);
      expect(createPageSchema.safeParse({ contentJson: '{}', contentText: 'ok' }).success).toBe(true);
    });
  });

  describe('client IP & rate limit store', () => {
    it('prefers cf-connecting-ip when trustProxy is on', async () => {
      const app = new Hono();
      app.get('/', (c) => c.text(extractClientIp(c, c.req.query('trust') === '1')));
      const headers = { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1, 10.0.0.1' };
      expect(await (await app.request('/?trust=1', { headers })).text()).toBe('203.0.113.9');
      expect(await (await app.request('/?trust=0', { headers })).text()).toBe('127.0.0.1');
    });

    it('locks out via an injected store and survives limiter re-creation (simulated DO wake-up)', () => {
      const store = new MemoryRateLimitStore();
      const now = 1_000_000;
      const a = new DualDimensionRateLimiter({ store });
      for (let i = 0; i < 5; i += 1) a.recordFailure('login', '1.1.1.1', 'alice', now);
      const b = new DualDimensionRateLimiter({ store });
      expect(b.check('login', '1.1.1.1', 'alice', now + 1000).allowed).toBe(false);
      b.purgeExpired(now + 1000);
      expect(b.check('login', '1.1.1.1', 'alice', now + 1000).allowed).toBe(false);
      b.purgeExpired(now + 16 * 60 * 1000);
      expect(store.get('login:acct:alice')).toBeUndefined();
    });
  });
});
