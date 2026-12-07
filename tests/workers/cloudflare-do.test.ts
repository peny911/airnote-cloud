import { env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { DoSqliteBlobStorage } from '../../src/server/adapters/cloudflare/do-sqlite-blob';
import { DoSqliteDb } from '../../src/server/adapters/cloudflare/do-sqlite';
import { resolveDoMasterKey } from '../../src/server/adapters/cloudflare/do-master-key';
import { decodeAirNoteArchive } from '../../src/server/security/backup-archive';
import { NODE_ATTACHMENT_TEXT, NODE_BACKUP_BASE64, NODE_RECOVERY_CODE, NODE_USER } from './fixtures/node-backup.fixture';
import { ADMIN_PASSWORD, ORIGIN, type Session, api, login, sessionFrom, setupAdmin, statusOf } from './helpers';

const stub = () => env.AIRNOTE_DO.getByName('default');

async function sql<T = Record<string, unknown>>(query: string, ...params: unknown[]): Promise<T[]> {
  return runInDurableObject(stub(), (_instance, state) =>
    state.storage.sql.exec(query, ...(params as SqlStorageValue[])).toArray() as T[],
  );
}

async function createMember(admin: Session, username: string): Promise<Session> {
  const res = await api('/api/admin/users', { method: 'POST', session: admin, json: { username, displayName: username } });
  expect(res.status).toBe(201);
  const { temporaryPassword } = await res.json<{ temporaryPassword: string }>();
  const loginRes = await login(username, temporaryPassword);
  expect(loginRes.status).toBe(200);
  return sessionFrom(loginRes);
}

async function firstSectionId(session: Session): Promise<string> {
  const { notebooks } = await (await api('/api/notebooks', { session })).json<{ notebooks: Array<{ id: string }> }>();
  const { sections } = await (
    await api(`/api/notebooks/${notebooks[0].id}/sections`, { session })
  ).json<{ sections: Array<{ id: string }> }>();
  return sections[0].id;
}

async function createPage(session: Session, title: string, contentText = '', clientId?: string): Promise<string> {
  const secId = await firstSectionId(session);
  const res = await api(`/api/sections/${secId}/pages`, {
    method: 'POST',
    session,
    json: { title, contentText, contentJson: JSON.stringify({ type: 'doc', content: [] }) },
    headers: clientId ? { 'x-airnote-client-id': clientId } : undefined,
  });
  expect(res.status).toBe(201);
  return (await res.json<{ page: { id: string } }>()).page.id;
}

async function uploadAttachment(session: Session, pageId: string, bytes: Uint8Array, name: string): Promise<string> {
  const form = new FormData();
  form.append('file', new File([bytes], name, { type: 'application/octet-stream' }));
  const res = await api(`/api/pages/${pageId}/attachments`, { method: 'POST', session, body: form });
  expect(res.status).toBe(201);
  return (await res.json<{ attachment: { id: string } }>()).attachment.id;
}

function randomBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let off = 0; off < size; off += 65536) crypto.getRandomValues(out.subarray(off, off + 65536));
  return out;
}

afterEach(async () => {
  await reset();
});

describe('Cloudflare Durable Object runtime (real workerd + SQLite DO)', () => {
  it('first-run setup is atomic under concurrent requests and seeds exactly one welcome page', async () => {
    const attempt = (u: string) =>
      api('/api/auth/setup', { method: 'POST', json: { username: u, displayName: u, password: ADMIN_PASSWORD } });
    const results = await Promise.all([attempt('admin1'), attempt('admin2'), attempt('admin3')]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403]);
    expect(await sql('SELECT id FROM users')).toHaveLength(1);
    expect(await sql('SELECT id FROM notebooks')).toHaveLength(1);
    const meta = await sql<{ key: string }>('SELECT key FROM _system_meta ORDER BY key');
    expect(meta.map((m) => m.key)).toEqual(['auto_master_key', 'master_key_fingerprint', 'schema_version']);
  });

  it('long Chinese and literal %/_ queries work (no 50-byte LIKE limit) and stay user-isolated', async () => {
    const admin = await setupAdmin();
    const phrase = '轻盈私密的网络记事本支持多端实时同步与全文检索功能';
    const pageId = await createPage(admin, '长句', `开头 ${phrase} 结尾`);
    await createPage(admin, 'Rate 100%_done');
    const search = await (await api(`/api/search?q=${encodeURIComponent(phrase)}`, { session: admin })).json<{
      results: Array<{ id: string }>;
    }>();
    expect(search.results.map((r) => r.id)).toContain(pageId);
    const pct = await (await api(`/api/pages/quick-search?q=${encodeURIComponent('100%_')}`, { session: admin })).json<{
      pages: Array<{ title: string }>;
    }>();
    expect(pct.pages.map((p) => p.title)).toEqual(['Rate 100%_done']);

    const member = await createMember(admin, 'member');
    const other = await (await api(`/api/search?q=${encodeURIComponent(phrase)}`, { session: member })).json<{
      results: unknown[];
    }>();
    expect(other.results).toEqual([]);
  });

  it('rejects page content above 6 MB (DO row limit is 8 MB)', async () => {
    const admin = await setupAdmin();
    const pageId = await createPage(admin, 'big');
    const big = '记'.repeat(1_100_000); // 3.3 MB in UTF-8
    const res = await api(`/api/pages/${pageId}`, {
      method: 'PATCH',
      session: admin,
      json: { contentJson: JSON.stringify({ t: big }), contentText: big },
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: { message: string } }>()).error.message).toMatch(/6 MB/);
  });

  it('stores attachments as 1 MiB chunks with strict per-user isolation', async () => {
    const admin = await setupAdmin();
    const pageId = await createPage(admin, 'files');
    const bytes = randomBytes(2.5 * 1024 * 1024);
    const attId = await uploadAttachment(admin, pageId, bytes, 'big.bin');

    const chunks = await sql<{ n: number }>('SELECT count(*) AS n FROM attachment_chunks');
    expect(chunks[0].n).toBe(3);

    const dl = await api(`/api/attachments/${attId}?download=1`, { session: admin });
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(bytes);
    expect(dl.headers.get('content-disposition')).toContain('big.bin');

    const member = await createMember(admin, 'member');
    expect((await api(`/api/attachments/${attId}`, { session: member })).status).toBe(404);

    // 永久删除页面后分块随之删除
    expect((await api(`/api/pages/${pageId}?permanent=true`, { method: 'DELETE', session: admin })).status).toBe(200);
    expect((await sql<{ n: number }>('SELECT count(*) AS n FROM attachment_chunks'))[0].n).toBe(0);
  });

  it('DoSqliteBlobStorage.deleteMany batches beyond the 100 bound-parameter limit', async () => {
    await setupAdmin();
    const remaining = await runInDurableObject(stub(), async (_i, state) => {
      const storage = new DoSqliteBlobStorage(new DoSqliteDb(state.storage));
      const paths = Array.from({ length: 205 }, (_, i) => `u1/f${i}.bin`);
      for (const p of paths) await storage.put('u1', p, new Uint8Array([1, 2, 3]));
      await storage.put('u2', 'u2/keep.bin', new Uint8Array([9]));
      await storage.deleteMany('u1', paths);
      // 跨用户删除无效
      await storage.deleteMany('u1', ['u2/keep.bin']);
      return state.storage.sql.exec('SELECT storage_path FROM attachment_chunks').toArray();
    });
    expect(remaining).toEqual([{ storage_path: 'u2/keep.bin' }]);
  });

  it('db.transaction nests like a savepoint and run().changes ignores index writes', async () => {
    await setupAdmin();
    const result = await runInDurableObject(stub(), (_i, state) => {
      const db = new DoSqliteDb(state.storage);
      db.exec('CREATE TABLE t (v TEXT NOT NULL); CREATE INDEX t_v ON t(v); CREATE INDEX t_v2 ON t(v, v)');
      db.transaction(() => {
        db.prepare('INSERT INTO t VALUES (?)').run('outer');
        try {
          db.transaction(() => {
            db.prepare('INSERT INTO t VALUES (?)').run('inner');
            throw new Error('inner');
          });
        } catch {
          /* swallowed */
        }
      });
      const changes = db.prepare('UPDATE t SET v = ? WHERE v = ?').run('updated', 'outer').changes;
      return { rows: db.prepare('SELECT v FROM t').all(), changes };
    });
    expect(result).toEqual({ rows: [{ v: 'updated' }], changes: 1 });
  });

  it('enforces foreign-key cascades when an admin deletes a member', async () => {
    const admin = await setupAdmin();
    const member = await createMember(admin, 'member');
    const pageId = await createPage(member, 'member page');
    await uploadAttachment(member, pageId, new Uint8Array([1, 2, 3]), 'a.txt');
    const memberId = (await sql<{ id: string }>("SELECT id FROM users WHERE username = 'member'"))[0].id;
    expect((await api(`/api/admin/users/${memberId}`, { method: 'DELETE', session: admin })).status).toBe(200);
    for (const table of ['sessions', 'notebooks', 'sections', 'pages', 'attachments']) {
      expect(await sql(`SELECT 1 FROM ${table} WHERE user_id = ?`, memberId)).toEqual([]);
    }
    expect(await sql('SELECT 1 FROM attachment_chunks WHERE user_id = ?', memberId)).toEqual([]);
  });

  describe('WebSocket hibernation channel', () => {
    async function openWs(session: Session, clientId: string, origin: string | null = ORIGIN) {
      return api(`/api/events/ws?clientId=${clientId}`, { session, headers: { upgrade: 'websocket' }, origin });
    }

    function collect(ws: WebSocket) {
      const messages: Array<{ kind: string; event?: { type: string; sourceClientId?: string } }> = [];
      let closeCode: number | null = null;
      ws.addEventListener('message', (e) => messages.push(JSON.parse(String(e.data))));
      ws.addEventListener('close', (e) => {
        closeCode = e.code;
      });
      return { messages, closed: () => closeCode };
    }

    const tick = () => new Promise((r) => setTimeout(r, 50));

    it('rejects cross-site and Origin-less handshakes (CSWSH) and unauthenticated users', async () => {
      const admin = await setupAdmin();
      expect(await statusOf(openWs(admin, 'a', null))).toBe(403);
      expect(await statusOf(openWs(admin, 'a', 'https://evil.example'))).toBe(403);
      expect(await statusOf(openWs({ cookie: 'airnote_session=bogus' }, 'a'))).toBe(401);
      expect(await statusOf(api('/api/events/ws', { session: admin }))).toBe(426);
    });

    it('broadcasts to other tabs of the same user only, skips self-echo, and kicks on logout', async () => {
      const admin = await setupAdmin();
      const member = await createMember(admin, 'member');

      const resA = await openWs(admin, 'tab-a');
      const resB = await openWs(admin, 'tab-b');
      const resM = await openWs(member, 'tab-m');
      expect(resA.status).toBe(101);
      const [a, b, m] = [resA.webSocket!, resB.webSocket!, resM.webSocket!];
      a.accept();
      b.accept();
      m.accept();
      const [ca, cb, cm] = [collect(a), collect(b), collect(m)];

      await createPage(admin, 'from tab a', '', 'tab-a');
      await tick();
      expect(cb.messages.filter((x) => x.kind === 'workspace').map((x) => x.event?.type)).toEqual(['page.created']);
      expect(ca.messages.filter((x) => x.kind === 'workspace')).toEqual([]);
      expect(cm.messages.filter((x) => x.kind === 'workspace')).toEqual([]);

      expect(await statusOf(api('/api/auth/logout', { method: 'POST', session: admin }))).toBe(200);
      await tick();
      expect(ca.closed()).toBe(4001);
      expect(cb.closed()).toBe(4001);
      expect(cm.closed()).toBeNull();
      m.close(1000, 'done');
    });
  });

  it('keeps brute-force lockout across Durable Object eviction (persistent rate-limit store)', async () => {
    await setupAdmin();
    for (let i = 0; i < 5; i += 1) {
      expect(await statusOf(login('admin', 'wrong-password'))).toBe(401);
    }
    expect(await statusOf(login('admin', ADMIN_PASSWORD))).toBe(429);
    await evictDurableObject(stub(), { webSockets: 'close' });
    expect(await statusOf(login('admin', ADMIN_PASSWORD))).toBe(429);
    expect((await sql('SELECT key FROM rate_limit_buckets')).length).toBeGreaterThan(0);
  });

  it('hourly alarm purges expired sessions and reschedules itself', async () => {
    await setupAdmin();
    await sql('UPDATE sessions SET expires_at = 1');
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await sql('SELECT id FROM sessions')).toEqual([]);
    const next = await runInDurableObject(stub(), (_i, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now());
  });

  it('treats MASTER_KEY "auto" (deploy-wizard default) like unset, and pins an explicit key on first use', async () => {
    await setupAdmin();
    const result = await runInDurableObject(stub(), (_i, state) => {
      const db = new DoSqliteDb(state.storage);
      const autoHex = (db.prepare("SELECT value FROM _system_meta WHERE key = 'auto_master_key'").get() as { value: string }).value;
      const same = [resolveDoMasterKey(db, 'auto'), resolveDoMasterKey(db, ' AUTO '), resolveDoMasterKey(db, undefined), resolveDoMasterKey(db, '')]
        .every((k) => k.toString('hex') === autoHex);
      let mismatch = '';
      try {
        resolveDoMasterKey(db, 'ab'.repeat(32));
      } catch (err) {
        mismatch = (err as Error).name;
      }
      // 全新实例：显式 64 位十六进制在首次启动时被固定
      db.exec("DELETE FROM _system_meta WHERE key IN ('auto_master_key', 'master_key_fingerprint')");
      const explicit = resolveDoMasterKey(db, 'cd'.repeat(32)).toString('hex');
      let revertedToAuto = '';
      try {
        resolveDoMasterKey(db, 'auto');
      } catch (err) {
        revertedToAuto = (err as Error).message;
      }
      return { same, mismatch, explicit, revertedToAuto };
    });
    expect(result.same).toBe(true);
    expect(result.mismatch).toBe('MasterKeyMismatchError');
    expect(result.explicit).toBe('cd'.repeat(32));
    expect(result.revertedToAuto).toMatch(/恢复原来的 MASTER_KEY/);
  });

  it('fails fast with a clear 503 when the master key fingerprint no longer matches', async () => {
    await setupAdmin();
    await sql("UPDATE _system_meta SET value = 'deadbeef' WHERE key = 'master_key_fingerprint'");
    await evictDurableObject(stub(), { webSockets: 'close' });
    const res = await api('/api/portal');
    expect(res.status).toBe(503);
    const body = await res.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('INSTANCE_INIT_FAILED');
    expect(body.error.message).toMatch(/主密钥/);
  });

  it('migrates a NAS backup: argon2 password verifies via pure-JS argon2, is rehashed to PBKDF2, recovery code works', async () => {
    const admin = await setupAdmin();
    const form = new FormData();
    const raw = Uint8Array.from(atob(NODE_BACKUP_BASE64), (ch) => ch.charCodeAt(0));
    form.append('file', new File([raw], 'nas.airnote'));
    form.append('mode', 'merge');
    const imp = await api('/api/admin/data/import', { method: 'POST', session: admin, body: form });
    expect(imp.status).toBe(200);

    const before = await sql<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'nasuser'");
    expect(before[0].password_hash.startsWith('$argon2id$')).toBe(true);

    const res = await login(NODE_USER.username, NODE_USER.password);
    expect(res.status).toBe(200);
    const { status, challengeToken } = await res.json<{ status: string; challengeToken: string }>();
    expect(status).toBe('requires_2fa');

    const after = await sql<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'nasuser'");
    expect(after[0].password_hash).toMatch(/^\$pbkdf2-sha256\$i=100000\$/);

    const verify = await api('/api/auth/verify-2fa', {
      method: 'POST',
      json: { challengeToken, code: NODE_RECOVERY_CODE, isRecoveryCode: true },
    });
    expect(verify.status).toBe(200);
    const nasSession = sessionFrom(verify);
    const att = await api('/api/attachments/att-1', { session: nasSession });
    expect(await att.text()).toBe(NODE_ATTACHMENT_TEXT);

    // 改存后的新哈希仍可登录
    expect((await login(NODE_USER.username, NODE_USER.password)).status).toBe(200);
  });

  it('exports large instances as volumes (data + attachment parts) and restores missing blobs from file volumes', async () => {
    const admin = await setupAdmin();
    const pageId = await createPage(admin, 'vol');
    const blobs = [randomBytes(600 * 1024), randomBytes(600 * 1024), randomBytes(600 * 1024)];
    const ids: string[] = [];
    for (const [i, b] of blobs.entries()) ids.push(await uploadAttachment(admin, pageId, b, `f${i}.bin`));

    // MAX_BACKUP_ATTACHMENT_MB=1（见 vitest.workers.config.ts）
    const first = await api('/api/admin/data/export', { session: admin });
    expect(first.status).toBe(409);
    const { error } = await first.json<{ error: { code: string; details: { totalVolumes: number } } }>();
    expect(error.code).toBe('BACKUP_VOLUMES_REQUIRED');
    const total = error.details.totalVolumes;
    expect(total).toBe(4);

    const volumes: Uint8Array[] = [];
    for (let i = 1; i <= total; i += 1) {
      const res = await api(`/api/admin/data/export?volume=${i}`, { session: admin });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toMatch(new RegExp(`part0${i}of0${total}`));
      volumes.push(new Uint8Array(await res.arrayBuffer()));
    }
    const decoded = volumes.map((v) => decodeAirNoteArchive(Buffer.from(v)));
    expect(decoded[0].volume?.kind).toBe('data');
    expect(decoded[0].files).toEqual([]);
    expect(decoded[0].tables.attachments).toHaveLength(3);
    expect(decoded.slice(1).every((d) => d.volume?.kind === 'files' && d.files.length === 1)).toBe(true);

    // 模拟数据卷已导入、附件二进制缺失，然后依次导入附件分卷
    await sql('DELETE FROM attachment_chunks');
    for (const v of volumes.slice(1)) {
      const form = new FormData();
      form.append('file', new File([v], 'part.airnote'));
      form.append('mode', 'merge');
      const res = await api('/api/admin/data/import', { method: 'POST', session: admin, body: form });
      expect(res.status).toBe(200);
      expect((await res.json<{ mode: string; stats: { attachments: number } }>()).mode).toBe('attachments');
    }
    for (const [i, id] of ids.entries()) {
      const dl = await api(`/api/attachments/${id}`, { session: admin });
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(blobs[i]);
    }
  });
});
