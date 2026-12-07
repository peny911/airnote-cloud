/**
 * AirNote Cloud — Cloudflare Workers 入口 + 单实例 SQLite Durable Object。
 *
 * - 非 /api/* 请求由 wrangler.jsonc 的 assets 在边缘直接返回（run_worker_first: ["/api/*"]），不会进入本文件；
 * - /api/* 原样转发给名为 "default" 的 AirNoteDurableObject（保留 Cookie / Origin / cf-connecting-ip / Upgrade 头）；
 * - DO 内复用与 Node 完全相同的 Hono 应用（createApp），仅替换运行时适配器。
 *
 * 严禁在本文件依赖树中引入 node:fs / node:path / node:sqlite / argon2 / @hono/node-server。
 */
import { DurableObject } from 'cloudflare:workers';
import type { Hono } from 'hono';
import { buildWorkerConfig } from './adapters/cloudflare/config.js';
import { DoRateLimitStore } from './adapters/cloudflare/do-rate-limit-store.js';
import { resolveDoMasterKey } from './adapters/cloudflare/do-master-key.js';
import { DoSqliteDb } from './adapters/cloudflare/do-sqlite.js';
import { DoSqliteBlobStorage } from './adapters/cloudflare/do-sqlite-blob.js';
import { verifyArgon2idPortable } from './adapters/cloudflare/argon2-portable.js';
import { DoWebSocketEventHub, closeCodeForEcho } from './adapters/cloudflare/do-ws-hub.js';
import type { WorkerEnv } from './adapters/cloudflare/env.js';
import { R2BlobStorage } from './adapters/cloudflare/r2-blob.js';
import { FallbackBlobStorage } from './adapters/storage/fallback.js';
import { createApp } from './app.js';
import type { AppEnv } from './context.js';
import { purgeExpiredAuthState, runSchemaMigrations } from './db/schema.js';
import { Pbkdf2PasswordHasher } from './security/password.js';
import { DualDimensionRateLimiter } from './security/rate-limit.js';

export type { WorkerEnv } from './adapters/cloudflare/env.js';

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

function jsonResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export class AirNoteDurableObject extends DurableObject<WorkerEnv> {
  private app: Hono<AppEnv> | null = null;
  private db: DoSqliteDb | null = null;
  private rateLimiter: DualDimensionRateLimiter | null = null;
  private initError: Error | null = null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    // 心跳在边缘自动答复，不唤醒 DO、不计 GB-s
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      // 初始化失败（如 MASTER_KEY 指纹不匹配）不能直接抛出：抛出会重置 DO，
      // 请求永远到不了 fetch() 的运维提示。这里捕获后由 fetch() 返回 503。
      try {
        this.initialize();
        if ((await ctx.storage.getAlarm()) === null) {
          await ctx.storage.setAlarm(Date.now() + CLEANUP_INTERVAL_MS);
        }
      } catch (err) {
        this.initError = err instanceof Error ? err : new Error(String(err));
        console.error('[AirNote] Durable Object init failed:', this.initError.name);
      }
    });
  }

  private initialize(): void {
    const db = new DoSqliteDb(this.ctx.storage);
    runSchemaMigrations(db);

    const masterKey = resolveDoMasterKey(db, this.env.MASTER_KEY);
    const config = buildWorkerConfig(this.env, masterKey);
    const doBlobs = new DoSqliteBlobStorage(db);
    const storage = this.env.UPLOADS
      ? new FallbackBlobStorage(new R2BlobStorage(this.env.UPLOADS), doBlobs)
      : doBlobs;
    const rateLimiter = new DualDimensionRateLimiter({ store: new DoRateLimitStore(db) });
    const passwordHasher = new Pbkdf2PasswordHasher({
      lightweightRecoveryCodes: this.env.RECOVERY_CODE_HASH === 'sha256',
      legacyVerify: this.env.LEGACY_ARGON2 === 'off' ? undefined : verifyArgon2idPortable,
    });

    this.db = db;
    this.rateLimiter = rateLimiter;
    this.app = createApp({
      db,
      config,
      rateLimiter,
      storage,
      passwordHasher,
      eventHub: new DoWebSocketEventHub(this.ctx),
      realtimeTransport: 'ws',
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (this.initError || !this.app) {
      const message =
        this.initError?.name === 'MasterKeyMismatchError'
          ? this.initError.message
          : 'AirNote 实例初始化失败，请查看 Cloudflare 日志或联系管理员。';
      return jsonResponse(503, 'INSTANCE_INIT_FAILED', message);
    }
    return this.app.fetch(request);
  }

  async alarm(): Promise<void> {
    try {
      if (this.db) purgeExpiredAuthState(this.db);
      this.rateLimiter?.purgeExpired();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_INTERVAL_MS);
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // 正常心跳由 autoResponse 在边缘答复；若仍送达（如大小写不同）则兜底回复，其他客户端帧忽略
    if (typeof message === 'string' && message.trim().toLowerCase() === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(closeCodeForEcho(code), reason);
    } catch {
      // 已关闭
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // 已关闭
    }
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return env.AIRNOTE_DO.getByName('default').fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<WorkerEnv>;
