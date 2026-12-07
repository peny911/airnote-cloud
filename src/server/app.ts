import { Hono } from 'hono';
import type { PortalInfoResponse } from '../shared/types.js';
import { type AppDeps, type AppEnv, jsonError } from './context.js';
import { createCsrfMiddleware, createSecurityHeadersMiddleware } from './middleware/auth.js';
import { createAdminRoutes } from './routes/admin.js';
import { createAttachmentRoutes } from './routes/attachments.js';
import { createAuthRoutes } from './routes/auth.js';
import { createEventRoutes } from './routes/events.js';
import { createNotebookRoutes } from './routes/notebooks.js';
import { createPageRoutes } from './routes/pages.js';
import { createSearchRoutes } from './routes/search.js';
import { createSectionRoutes } from './routes/sections.js';
import { WorkspaceEventHub } from './realtime/event-hub.js';

/**
 * 运行时无关的 Hono 应用工厂（Node 与 Cloudflare DO 共用）。
 * 严禁在此文件引入 node:fs / node:path / @hono/node-server 等 Node 专属依赖；
 * Node 侧静态资源托管与本地 .dmg 提供器见 node-app.ts。
 */
export function createApp(rawDeps: AppDeps): Hono<AppEnv> {
  const deps: AppDeps = {
    ...rawDeps,
    eventHub: rawDeps.eventHub ?? new WorkspaceEventHub(),
  };
  const app = new Hono<AppEnv>();

  app.use('*', createSecurityHeadersMiddleware(deps));
  app.use('/api/*', createCsrfMiddleware(deps));

  app.get('/api/health', (c) => c.json({ ok: true, service: 'AirNote', timestamp: Date.now() }));

  app.get('/api/portal', (c) => {
    c.header('Cache-Control', 'no-store');
    const userCountRow = deps.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as
      | { cnt: number }
      | undefined;
    const initialized = Number(userCountRow?.cnt ?? 0) > 0;

    const realtimeTransport = deps.realtimeTransport ?? 'sse';

    const externalUrl = deps.config.desktopDownloadUrl;
    if (externalUrl) {
      const payload: PortalInfoResponse = {
        initialized,
        realtimeTransport,
        desktopClient: {
          available: true,
          platform: 'macOS',
          fileName: 'AirNote.dmg',
          downloadUrl: externalUrl,
          sizeBytes: null,
        },
      };
      return c.json(payload);
    }

    const release = deps.desktopRelease?.stat() ?? null;
    if (release) {
      const payload: PortalInfoResponse = {
        initialized,
        realtimeTransport,
        desktopClient: {
          available: true,
          platform: 'macOS',
          fileName: release.fileName,
          downloadUrl: '/api/portal/desktop-client',
          sizeBytes: release.sizeBytes,
        },
      };
      return c.json(payload);
    }

    const payload: PortalInfoResponse = {
      initialized,
      realtimeTransport,
      desktopClient: {
        available: false,
        platform: 'macOS',
        fileName: 'AirNote.dmg',
        downloadUrl: null,
        sizeBytes: null,
      },
    };
    return c.json(payload);
  });

  app.get('/api/portal/desktop-client', (c) => {
    const opened = deps.desktopRelease?.open() ?? null;
    if (!opened) {
      return jsonError(c, 404, 'NOT_FOUND', '当前实例尚未提供桌面客户端安装包');
    }

    const fileName = opened.info.fileName.replace(/["\r\n]/g, '');
    return new Response(opened.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Content-Length': String(opened.info.sizeBytes),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  });

  app.route('/api/auth', createAuthRoutes(deps));
  app.route('/api/admin', createAdminRoutes(deps));
  app.route('/api/events', createEventRoutes(deps));
  app.route('/api/notebooks', createNotebookRoutes(deps));
  app.route('/api/sections', createSectionRoutes(deps));
  app.route('/api/pages', createPageRoutes(deps));
  app.route('/api/search', createSearchRoutes(deps));
  app.route('/api/attachments', createAttachmentRoutes(deps));

  app.all('/api/*', (c) => jsonError(c, 404, 'NOT_FOUND', '请求的 API 接口不存在'));

  app.onError((err, c) => {
    console.error('[AirNote Error]', err);
    return jsonError(c, 500, 'INTERNAL_ERROR', '服务器内部错误，请稍后重试');
  });

  return app;
}
