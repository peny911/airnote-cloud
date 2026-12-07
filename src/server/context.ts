import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { SqlDb } from './adapters/db/types.js';
import type { BlobStorage } from './adapters/storage/types.js';
import type {
  AuthUser,
  RealtimeTransport,
  UserRole,
  UserStatus,
  WorkspaceEvent,
  WorkspaceEventType,
} from '../shared/types.js';
import type { AppConfig } from './config.js';
import type { WorkspaceEventHubLike } from './realtime/event-hub.js';
import type { PasswordHasher } from './security/password.js';
import type { DualDimensionRateLimiter } from './security/rate-limit.js';

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  must_change_password: number;
  created_at: number;
  last_login_at: number | null;
}

export interface AppDeps {
  db: SqlDb;
  config: AppConfig;
  rateLimiter: DualDimensionRateLimiter;
  /** 附件二进制存储（Node: LocalFsBlobStorage；Cloudflare: DoSqliteBlobStorage / R2BlobStorage） */
  storage: BlobStorage;
  /** 密码与恢复码哈希（Node: Argon2PasswordHasher；Cloudflare: Pbkdf2PasswordHasher） */
  passwordHasher: PasswordHasher;
  eventHub?: WorkspaceEventHubLike;
  /** 可选：实例自托管的桌面客户端安装包（Node 读取本地 .dmg；Cloudflare 不提供） */
  desktopRelease?: DesktopReleaseProvider;
  /** /api/portal 下发给前端的实时同步传输层，缺省 'sse' */
  realtimeTransport?: RealtimeTransport;
}

export interface DesktopReleaseInfo {
  fileName: string;
  sizeBytes: number;
}

export interface DesktopReleaseProvider {
  stat(): DesktopReleaseInfo | null;
  open(): { info: DesktopReleaseInfo; body: ReadableStream } | null;
}

export const CLIENT_ID_HEADER = 'x-airnote-client-id';

export function getSourceClientId(c: Context): string | null {
  const raw = c.req.header(CLIENT_ID_HEADER)?.trim();
  if (!raw) return null;
  return raw.slice(0, 64);
}

export function emitWorkspaceEvent(
  deps: AppDeps,
  c: Context<AppEnv>,
  type: WorkspaceEventType,
  extra: Omit<WorkspaceEvent, 'type' | 'sourceClientId' | 'timestamp'> = {},
): void {
  deps.eventHub?.publish(c.get('user').id, {
    type,
    sourceClientId: getSourceClientId(c),
    timestamp: Date.now(),
    ...extra,
  });
}

export interface AppEnv {
  Variables: {
    user: AuthUser;
    sessionId: string;
    clientIp: string;
  };
}

export function mapUserRow(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    totpEnabled: row.totp_enabled === 1,
    mustChangePassword: row.must_change_password === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

export function jsonError(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: unknown,
) {
  return c.json(
    {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    },
    status,
  );
}
