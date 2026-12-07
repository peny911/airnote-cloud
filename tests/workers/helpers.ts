import { exports } from 'cloudflare:workers';

export const ORIGIN = 'https://airnote.test';

export interface Session {
  cookie: string;
}

export async function api(
  path: string,
  init: RequestInit & { session?: Session | null; json?: unknown; origin?: string | null } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin) headers.set('origin', origin);
  else headers.delete('origin');
  if (init.session) headers.set('cookie', init.session.cookie);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, body }));
}

export function sessionFrom(res: Response): Session {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(/airnote_session=([^;]+)/);
  if (!match) throw new Error(`no session cookie in: ${raw}`);
  return { cookie: `airnote_session=${match[1]}` };
}

export const ADMIN_PASSWORD = 'Admin-Pass-2026!';

export async function setupAdmin(username = 'admin'): Promise<Session> {
  const res = await api('/api/auth/setup', {
    method: 'POST',
    json: { username, displayName: '管理员', password: ADMIN_PASSWORD },
  });
  const body = await res.text();
  if (res.status !== 201) throw new Error(`setup failed: ${res.status} ${body}`);
  return sessionFrom(res);
}

export async function login(username: string, password: string): Promise<Response> {
  return api('/api/auth/login', { method: 'POST', json: { username, password } });
}

/** 读取并丢弃响应体后返回状态码（未消费的响应体会让 DO 保持活动引用，导致无法驱逐）。 */
export async function statusOf(res: Promise<Response> | Response): Promise<number> {
  const r = await res;
  await r.arrayBuffer().catch(() => undefined);
  return r.status;
}
