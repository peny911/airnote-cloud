import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeSqliteDb } from '../src/server/adapters/db/node-sqlite.js';
import { loadConfig } from '../src/server/config.js';
import { initDatabase } from '../src/server/db/client.js';
import { createNodeApp } from '../src/server/node-app.js';
import { decodeAirNoteArchive } from '../src/server/security/backup-archive.js';
import { generateId } from '../src/server/security/crypto.js';
import { hashPassword } from '../src/server/security/password-argon2.js';
import { DualDimensionRateLimiter } from '../src/server/security/rate-limit.js';

describe('Phase 7 — Node runtime: volume export (NAS → Cloudflare migration) & WS route', () => {
  let db: NodeSqliteDb;
  let uploadsDir: string;
  let app: ReturnType<typeof createNodeApp>;
  let cookie: string;

  beforeEach(async () => {
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airnote-p7-vol-'));
    db = initDatabase(':memory:', uploadsDir);
    const config = loadConfig({
      dbPath: ':memory:',
      uploadsDir,
      nodeEnv: 'test',
      masterKey: crypto.randomBytes(32),
      cookieSecure: false,
    });
    app = createNodeApp({ db, config, rateLimiter: new DualDimensionRateLimiter() });
    db.prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, status, must_change_password, created_at)
       VALUES (?, 'admin', 'Admin', ?, 'admin', 'active', 0, ?)`,
    ).run(generateId(), await hashPassword('AdminPassword!123'), Date.now());
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword!123' }),
    });
    cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  });

  afterEach(() => {
    db.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('exports a single archive by default and volumes when splitMb is requested', async () => {
    const nbRes = await app.request('/api/notebooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name: 'NB' }),
    });
    const { defaultSection } = (await nbRes.json()) as { defaultSection: { id: string } };
    const pageRes = await app.request(`/api/sections/${defaultSection.id}/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'P' }),
    });
    const { page } = (await pageRes.json()) as { page: { id: string } };
    for (let i = 0; i < 3; i += 1) {
      const form = new FormData();
      form.append('file', new File([crypto.randomBytes(2.5 * 1024 * 1024)], `f${i}.bin`));
      const up = await app.request(`/api/pages/${page.id}/attachments`, { method: 'POST', headers: { cookie }, body: form });
      expect(up.status).toBe(201);
    }

    const full = await app.request('/api/admin/data/export', { headers: { cookie } });
    expect(full.status).toBe(200);
    expect(decodeAirNoteArchive(Buffer.from(await full.arrayBuffer())).files).toHaveLength(3);

    const needVolumes = await app.request('/api/admin/data/export?splitMb=5', { headers: { cookie } });
    expect(needVolumes.status).toBe(409);
    const { error } = (await needVolumes.json()) as { error: { details: { totalVolumes: number } } };
    expect(error.details.totalVolumes).toBe(3);
    const v2 = await app.request('/api/admin/data/export?splitMb=5&volume=2', { headers: { cookie } });
    const decoded = decodeAirNoteArchive(Buffer.from(await v2.arrayBuffer()));
    expect(decoded.volume).toMatchObject({ index: 2, total: 3, kind: 'files' });
    expect(decoded.files).toHaveLength(2);
    expect(decoded.files.every((f) => typeof f.attachmentId === 'string')).toBe(true);
  });

  it('does not offer the WebSocket channel on Node (SSE only) and still enforces Origin', async () => {
    const portal = (await (await app.request('/api/portal')).json()) as { realtimeTransport: string };
    expect(portal.realtimeTransport).toBe('sse');
    const crossSite = await app.request('http://localhost/api/events/ws', {
      headers: { cookie, origin: 'https://evil.example', upgrade: 'websocket' },
    });
    expect(crossSite.status).toBe(403);
    const sameSite = await app.request('http://localhost/api/events/ws', {
      headers: { cookie, origin: 'http://localhost', upgrade: 'websocket' },
    });
    expect(sameSite.status).toBe(404);
  });
});
