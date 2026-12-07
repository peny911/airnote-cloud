import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeSqliteDb } from '../src/server/adapters/db/node-sqlite.js';
import * as OTPAuth from 'otpauth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPageMarkdownDocument,
  sanitizeMarkdownFilename,
  tiptapJsonToMarkdown,
} from '../src/client/utils/markdown.js';
import { createNodeApp as createApp } from '../src/server/node-app.js';
import { loadConfig } from '../src/server/config.js';
import { initDatabase } from '../src/server/db/client.js';
import { createScopedDb } from '../src/server/db/scoped.js';
import { generateId } from '../src/server/security/crypto.js';
import { hashPassword } from '../src/server/security/password-argon2.js';
import { DualDimensionRateLimiter } from '../src/server/security/rate-limit.js';

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/airnote_session=([^;]+)/);
  if (!match) {
    throw new Error(`Expected airnote_session cookie, got: ${setCookie}`);
  }
  return `airnote_session=${match[1]}`;
}

function generateCurrentTotp(username: string, secretBase32: string): string {
  const totp = new OTPAuth.TOTP({
    issuer: 'AirNote',
    label: username,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate();
}

describe('AirNote Phase 5 — User Delete, Proprietary Backup Import/Export & Markdown Export', () => {
  let db: NodeSqliteDb;
  let uploadsDir: string;
  let app: ReturnType<typeof createApp>;

  async function seedUser(opts: {
    username: string;
    displayName: string;
    password: string;
    role: 'admin' | 'user';
  }) {
    const id = generateId();
    const hash = await hashPassword(opts.password);
    db.prepare(
      `INSERT INTO users (
         id, username, display_name, password_hash, role, status,
         totp_enabled, must_change_password, created_at
       ) VALUES (?, ?, ?, ?, ?, 'active', 0, 0, ?)`,
    ).run(id, opts.username, opts.displayName, hash, opts.role, Date.now());
    return id;
  }

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  beforeEach(async () => {
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airnote-p5-uploads-'));
    db = initDatabase(':memory:', uploadsDir);
    const config = loadConfig({
      dbPath: ':memory:',
      uploadsDir,
      nodeEnv: 'test',
      masterKey: crypto.randomBytes(32),
      cookieSecure: false,
    });
    app = createApp({
      db,
      config,
      rateLimiter: new DualDimensionRateLimiter({ maxFailures: 10, lockoutMs: 60_000 }),
    });

    await seedUser({
      username: 'admin@airnote.local',
      displayName: '超级管理员',
      password: 'AdminPassword!123',
      role: 'admin',
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('permanently deletes a user along with all their notes, FTS entries, sessions, and uploads', async () => {
    const bobId = await seedUser({
      username: 'bob@airnote.local',
      displayName: 'Bob',
      password: 'BobPassword!123',
      role: 'user',
    });

    const bobCookie = await loginAs('bob@airnote.local', 'BobPassword!123');
    const scopedBob = createScopedDb(db, bobId);
    const { defaultSection } = scopedBob.createNotebook({ name: 'Bob Private' });
    const bobPage = scopedBob.createPage(defaultSection!.id, {
      title: 'Secret Plan',
      contentText: 'Top secret body content',
    });

    // Create a mock upload file for Bob
    const bobUploadDir = path.join(uploadsDir, bobId);
    fs.mkdirSync(bobUploadDir, { recursive: true });
    fs.writeFileSync(path.join(bobUploadDir, 'hello.txt'), 'secret-attachment');
    db.prepare(
      `INSERT INTO attachments (id, user_id, page_id, filename, mime_type, size_bytes, storage_path, created_at)
       VALUES (?, ?, ?, 'hello.txt', 'text/plain', 17, ?, ?)`,
    ).run(generateId(), bobId, bobPage!.id, `${bobId}/hello.txt`, Date.now());

    const adminCookie = await loginAs('admin@airnote.local', 'AdminPassword!123');

    // Admin cannot delete themselves
    const adminRow = db
      .prepare('SELECT id FROM users WHERE username = ?')
      .get('admin@airnote.local') as { id: string };
    const selfDelRes = await app.request(`/api/admin/users/${adminRow.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(selfDelRes.status).toBe(400);

    // Non-admin cannot delete users
    const nonAdminDel = await app.request(`/api/admin/users/${adminRow.id}`, {
      method: 'DELETE',
      headers: { Cookie: bobCookie },
    });
    expect(nonAdminDel.status).toBe(403);

    // Admin deletes Bob
    const delRes = await app.request(`/api/admin/users/${bobId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delRes.status).toBe(200);

    // Verify all Bob's DB records, FTS, sessions, and upload directory are gone
    expect(db.prepare('SELECT id FROM users WHERE id = ?').get(bobId)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS c FROM notebooks WHERE user_id = ?').get(bobId)).toEqual({
      c: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS c FROM pages WHERE user_id = ?').get(bobId)).toEqual({
      c: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS c FROM pages_fts WHERE user_id = ?').get(bobId)).toEqual({
      c: 0,
    });
    expect(fs.existsSync(bobUploadDir)).toBe(false);

    // Bob's old session cookie is now invalid
    const bobMe = await app.request('/api/auth/me', { headers: { Cookie: bobCookie } });
    expect(bobMe.status).toBe(401);
  });

  it('exports proprietary .airnote archive, rejects invalid files, and supports merge + 2FA-protected overwrite import', async () => {
    const adminCookie = await loginAs('admin@airnote.local', 'AdminPassword!123');
    const adminRow = db
      .prepare('SELECT id FROM users WHERE username = ?')
      .get('admin@airnote.local') as { id: string };

    // Create sample data & attachment
    const scoped = createScopedDb(db, adminRow.id);
    const { defaultSection } = scoped.createNotebook({ name: '导出测试本' });
    const page = scoped.createPage(defaultSection!.id, {
      title: '关键归档笔记',
      contentText: '这是一段需要完整备份与恢复的内容',
    });

    const userDir = path.join(uploadsDir, adminRow.id);
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'sample.txt'), 'backup-file-bytes');
    db.prepare(
      `INSERT INTO attachments (id, user_id, page_id, filename, mime_type, size_bytes, storage_path, created_at)
       VALUES (?, ?, ?, 'sample.txt', 'text/plain', 17, ?, ?)`,
    ).run(generateId(), adminRow.id, page!.id, `${adminRow.id}/sample.txt`, Date.now());

    // 1. Export proprietary .airnote file
    const exportRes = await app.request('/api/admin/data/export', {
      method: 'GET',
      headers: { Cookie: adminCookie },
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('content-disposition')).toContain('.airnote');
    const archiveBytes = new Uint8Array(await exportRes.arrayBuffer());
    expect(Buffer.from(archiveBytes.subarray(0, 16)).toString('ascii')).toBe('AIRNOTE_ARCHIVE1');

    // 2. Reject invalid/foreign file
    const badForm = new FormData();
    badForm.append('file', new File(['{"not":"airnote"}'], 'fake.airnote'));
    badForm.append('mode', 'merge');
    const badRes = await app.request('/api/admin/data/import', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // 3. Overwrite import blocked if admin has not enabled 2FA
    const no2faForm = new FormData();
    no2faForm.append('file', new File([archiveBytes], 'backup.airnote'));
    no2faForm.append('mode', 'overwrite');
    no2faForm.append('totpCode', '123456');
    no2faForm.append('newAdminUsername', 'newadmin@airnote.local');
    no2faForm.append('newAdminDisplayName', '新管理员');
    no2faForm.append('newAdminPassword', 'NewAdminPass!456');
    const no2faRes = await app.request('/api/admin/data/import', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: no2faForm,
    });
    expect(no2faRes.status).toBe(403);

    // 4. Enable 2FA for current admin
    const setupRes = await app.request('/api/auth/2fa/setup', {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    const setupBody = (await setupRes.json()) as { setupToken: string; secret: string };
    const confirmCode = generateCurrentTotp('admin@airnote.local', setupBody.secret);
    const confirmRes = await app.request('/api/auth/2fa/confirm', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken: setupBody.setupToken, code: confirmCode }),
    });
    expect(confirmRes.status).toBe(200);
    const { recoveryCodes } = (await confirmRes.json()) as { recoveryCodes: string[] };

    // Add a temporary extra page that should be wiped on overwrite
    scoped.createPage(defaultSection!.id, {
      title: '临时待覆盖页面',
      contentText: '会被清空',
    });

    // 5. Execute overwrite import with recovery code + new admin info
    const overwriteForm = new FormData();
    overwriteForm.append('file', new File([archiveBytes], 'backup.airnote'));
    overwriteForm.append('mode', 'overwrite');
    overwriteForm.append('totpCode', recoveryCodes[0]!);
    overwriteForm.append('isRecoveryCode', 'true');
    overwriteForm.append('newAdminUsername', 'newadmin@airnote.local');
    overwriteForm.append('newAdminDisplayName', '新初始化管理员');
    overwriteForm.append('newAdminPassword', 'NewAdminPass!456');

    const overwriteRes = await app.request('/api/admin/data/import', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: overwriteForm,
    });
    expect(overwriteRes.status).toBe(200);
    const overwriteBody = (await overwriteRes.json()) as {
      ok: boolean;
      requiresRelogin: boolean;
      stats: { pages: number };
    };
    expect(overwriteBody.ok).toBe(true);
    expect(overwriteBody.requiresRelogin).toBe(true);
    expect(overwriteBody.stats.pages).toBe(1);

    // Verify new admin can log in and restored data + attachment file exist
    const newAdminCookie = await loginAs('newadmin@airnote.local', 'NewAdminPass!456');
    const meRes = await app.request('/api/auth/me', { headers: { Cookie: newAdminCookie } });
    expect(meRes.status).toBe(200);
    const restoredPage = db
      .prepare('SELECT title FROM pages WHERE id = ?')
      .get(page!.id) as { title: string } | undefined;
    expect(restoredPage?.title).toBe('关键归档笔记');
    expect(fs.readFileSync(path.join(uploadsDir, adminRow.id, 'sample.txt'), 'utf8')).toBe(
      'backup-file-bytes',
    );
  });

  it('converts TipTap JSON documents to clean Markdown and sanitizes filenames', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '小节标题' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '普通文字与 ' },
            { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' 及 ' },
            { type: 'text', text: 'code', marks: [{ type: 'code' }] },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '已完成任务' }] }],
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: '待办任务' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1;' }],
        },
      ],
    };

    const md = tiptapJsonToMarkdown(JSON.stringify(doc));
    expect(md).toContain('## 小节标题');
    expect(md).toContain('普通文字与 **加粗** 及 `code`');
    expect(md).toContain('- [x] 已完成任务');
    expect(md).toContain('- [ ] 待办任务');
    expect(md).toContain('```ts\nconst x = 1;\n```');

    const fullDoc = buildPageMarkdownDocument({
      title: '测试导出',
      contentJson: JSON.stringify(doc),
      contentText: '',
    });
    expect(fullDoc.startsWith('# 测试导出\n\n')).toBe(true);
    expect(sanitizeMarkdownFilename('A/B:C*D?')).toBe('A_B_C_D_.md');
  });
});
