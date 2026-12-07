import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeSqliteDb } from '../src/server/adapters/db/node-sqlite.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceEvent } from '../src/shared/types.js';
import { createNodeApp as createApp } from '../src/server/node-app.js';
import { loadConfig } from '../src/server/config.js';
import { initDatabase } from '../src/server/db/client.js';
import { WorkspaceEventHub } from '../src/server/realtime/event-hub.js';
import { generateId } from '../src/server/security/crypto.js';
import { hashPassword } from '../src/server/security/password-argon2.js';
import { DualDimensionRateLimiter } from '../src/server/security/rate-limit.js';

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/airnote_session=([^;]+)/);
  if (!match) throw new Error(`Missing session cookie: ${setCookie}`);
  return `airnote_session=${match[1]}`;
}

interface ParsedSseChunk {
  event?: string;
  data?: string;
}

function createSseReader(res: Response) {
  const body = res.body;
  if (!body) throw new Error('SSE response has no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: ParsedSseChunk[] = [];

  async function nextEvent(timeoutMs = 2000): Promise<ParsedSseChunk | null> {
    if (queue.length > 0) return queue.shift()!;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
        setTimeout(() => resolve({ timeout: true }), remaining),
      );
      const outcome = await Promise.race([readPromise, timeoutPromise]);
      if ('timeout' in outcome) return null;
      if (outcome.done) return null;

      buffer += decoder.decode(outcome.value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        if (!block.trim()) continue;
        const parsed: ParsedSseChunk = {};
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) parsed.event = line.slice(6).trim();
          else if (line.startsWith('data:')) parsed.data = line.slice(5).trim();
        }
        if (parsed.event || parsed.data) {
          queue.push(parsed);
        }
      }

      if (queue.length > 0) return queue.shift()!;
    }
    return null;
  }

  return {
    nextEvent,
    async close() {
      await reader.cancel().catch(() => undefined);
    },
  };
}

describe('AirNote Phase 6 — Multi-device SSE Realtime Sync & Optimistic Conflict Check', () => {
  let db: NodeSqliteDb;
  let uploadsDir: string;
  let eventHub: WorkspaceEventHub;
  let app: ReturnType<typeof createApp>;
  let cookieAlice: string;
  let cookieBob: string;

  async function seedAndLogin(username: string, role: 'admin' | 'user' = 'user') {
    const id = generateId();
    const password = 'StrongPassword!123';
    const hash = await hashPassword(password);
    db.prepare(
      `INSERT INTO users (
         id, username, display_name, password_hash, role, status,
         totp_enabled, must_change_password, created_at
       ) VALUES (?, ?, ?, ?, ?, 'active', 0, 0, ?)`,
    ).run(id, username, username, hash, role, Date.now());

    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  beforeEach(async () => {
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airnote-sse-test-'));
    db = initDatabase(':memory:', uploadsDir);
    eventHub = new WorkspaceEventHub();
    const config = loadConfig({
      dbPath: ':memory:',
      uploadsDir,
      nodeEnv: 'test',
      masterKey: crypto.randomBytes(32),
      cookieSecure: false,
    });
    app = createApp({ db, config, rateLimiter: new DualDimensionRateLimiter(), eventHub });

    cookieAlice = await seedAndLogin('alice@airnote.local', 'user');
    cookieBob = await seedAndLogin('bob@airnote.local', 'user');
  });

  afterEach(() => {
    eventHub.closeAll();
    db.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  });

  it('requires authentication for /api/events and sets reverse-proxy-safe SSE headers', async () => {
    const unauth = await app.request('/api/events');
    expect(unauth.status).toBe(401);

    const res = await app.request('/api/events?clientId=tab-a', {
      headers: { cookie: cookieAlice },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('cache-control')).toContain('no-cache');

    const reader = createSseReader(res);
    const first = await reader.nextEvent();
    expect(first?.event).toBe('connected');
    await reader.close();
  });

  it('broadcasts page updates to other tabs of the same user, suppresses self-echo, and isolates other users', async () => {
    // Seed notebook -> section -> page for Alice
    const nbRes = await app.request('/api/notebooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({ name: '工作笔记' }),
    });
    const { defaultSection } = await nbRes.json();

    const pageRes = await app.request(`/api/sections/${defaultSection.id}/pages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({ title: '初始标题', contentText: '初始正文' }),
    });
    const { page } = await pageRes.json();

    // Open SSE streams for Alice tab-A, Alice tab-B, and Bob
    const resA = await app.request('/api/events?clientId=alice-tab-A', {
      headers: { cookie: cookieAlice },
    });
    const resB = await app.request('/api/events?clientId=alice-tab-B', {
      headers: { cookie: cookieAlice },
    });
    const resBob = await app.request('/api/events?clientId=bob-tab-1', {
      headers: { cookie: cookieBob },
    });

    const readerA = createSseReader(resA);
    const readerB = createSseReader(resB);
    const readerBob = createSseReader(resBob);

    expect((await readerA.nextEvent())?.event).toBe('connected');
    expect((await readerB.nextEvent())?.event).toBe('connected');
    expect((await readerBob.nextEvent())?.event).toBe('connected');

    // Alice tab-A updates the page
    const patchRes = await app.request(`/api/pages/${page.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: cookieAlice,
        'x-airnote-client-id': 'alice-tab-A',
      },
      body: JSON.stringify({
        title: '来自客户端 A 的更新',
        contentText: '实时同步正文内容',
        expectedUpdatedAt: page.updatedAt,
      }),
    });
    expect(patchRes.status).toBe(200);
    const { page: updatedPage } = await patchRes.json();
    expect(updatedPage.updatedAt).toBeGreaterThan(page.updatedAt);

    // Alice tab-B receives the realtime workspace event
    const evtB = await readerB.nextEvent(1500);
    expect(evtB?.event).toBe('workspace');
    const payloadB = JSON.parse(evtB!.data!) as WorkspaceEvent;
    expect(payloadB.type).toBe('page.updated');
    expect(payloadB.pageId).toBe(page.id);
    expect(payloadB.updatedAt).toBe(updatedPage.updatedAt);
    expect(payloadB.sourceClientId).toBe('alice-tab-A');

    // Alice tab-A does NOT receive echo; Bob NEVER receives Alice's events
    expect(await readerA.nextEvent(120)).toBeNull();
    expect(await readerBob.nextEvent(120)).toBeNull();

    // Soft delete emits page.deleted to Alice tab-B
    const delRes = await app.request(`/api/pages/${page.id}`, {
      method: 'DELETE',
      headers: {
        cookie: cookieAlice,
        'x-airnote-client-id': 'alice-tab-A',
      },
    });
    expect(delRes.status).toBe(200);
    const delEvt = await readerB.nextEvent(1500);
    expect(delEvt?.event).toBe('workspace');
    const delPayload = JSON.parse(delEvt!.data!) as WorkspaceEvent;
    expect(delPayload.type).toBe('page.deleted');
    expect(delPayload.pageId).toBe(page.id);
    expect(delPayload.permanent).toBe(false);

    await readerA.close();
    await readerB.close();
    await readerBob.close();
  });

  it('enforces optimistic concurrency check (409 PAGE_CONFLICT) and allows explicit force overwrite', async () => {
    const nbRes = await app.request('/api/notebooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({ name: '冲突测试' }),
    });
    const { defaultSection } = await nbRes.json();

    const pageRes = await app.request(`/api/sections/${defaultSection.id}/pages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({ title: 'V1', contentText: 'V1 body' }),
    });
    const { page: v1 } = await pageRes.json();

    // Client A saves V2 with expectedUpdatedAt = V1.updatedAt -> succeeds
    const resA = await app.request(`/api/pages/${v1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({
        title: 'V2 from A',
        contentText: 'Body from A',
        expectedUpdatedAt: v1.updatedAt,
      }),
    });
    expect(resA.status).toBe(200);
    const { page: v2 } = await resA.json();
    expect(v2.updatedAt).toBeGreaterThan(v1.updatedAt);

    // Client B tries to save using stale V1.updatedAt -> 409 PAGE_CONFLICT with serverPage
    const resB = await app.request(`/api/pages/${v1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({
        title: 'V2 from B',
        contentText: 'Body from B',
        expectedUpdatedAt: v1.updatedAt,
      }),
    });
    expect(resB.status).toBe(409);
    const conflictBody = await resB.json();
    expect(conflictBody.error.code).toBe('PAGE_CONFLICT');
    expect(conflictBody.error.details.serverPage.title).toBe('V2 from A');
    expect(conflictBody.error.details.serverPage.updatedAt).toBe(v2.updatedAt);

    // Client B explicitly chooses "keep local & overwrite" (no expectedUpdatedAt) -> succeeds
    const forceRes = await app.request(`/api/pages/${v1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookieAlice },
      body: JSON.stringify({
        title: 'V3 forced by B',
        contentText: 'Body forced by B',
      }),
    });
    expect(forceRes.status).toBe(200);
    const { page: v3 } = await forceRes.json();
    expect(v3.title).toBe('V3 forced by B');
    expect(v3.updatedAt).toBeGreaterThan(v2.updatedAt);
  });

  it('disconnects active SSE streams when the session logs out', async () => {
    const res = await app.request('/api/events?clientId=logout-tab', {
      headers: { cookie: cookieAlice },
    });
    const reader = createSseReader(res);
    expect((await reader.nextEvent())?.event).toBe('connected');
    expect(eventHub.getSubscriberCount()).toBe(1);

    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: cookieAlice },
    });
    expect(logoutRes.status).toBe(200);
    expect(eventHub.getSubscriberCount()).toBe(0);

    await reader.close();
  });
});
