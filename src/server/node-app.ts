import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { serveStatic } from '@hono/node-server/serve-static';
import { LocalFsBlobStorage } from './adapters/storage/local-fs.js';
import { createApp } from './app.js';
import type { AppDeps, DesktopReleaseInfo, DesktopReleaseProvider } from './context.js';
import { Argon2PasswordHasher } from './security/password-argon2.js';

/** 读取本地 dist/desktop/AirNote.dmg（或 DESKTOP_RELEASE_PATH）作为桌面客户端安装包。 */
export class LocalDesktopReleaseProvider implements DesktopReleaseProvider {
  private readonly releasePath: string;

  constructor(releasePath: string) {
    this.releasePath = path.resolve(process.cwd(), releasePath);
  }

  stat(): DesktopReleaseInfo | null {
    try {
      const stat = fs.statSync(this.releasePath);
      if (!stat.isFile()) return null;
      return { fileName: path.basename(this.releasePath) || 'AirNote.dmg', sizeBytes: stat.size };
    } catch {
      return null;
    }
  }

  open(): { info: DesktopReleaseInfo; body: ReadableStream } | null {
    const info = this.stat();
    if (!info) return null;
    const body = Readable.toWeb(fs.createReadStream(this.releasePath)) as ReadableStream;
    return { info, body };
  }
}

export type NodeAppDeps = Omit<AppDeps, 'storage' | 'passwordHasher'> &
  Partial<Pick<AppDeps, 'storage' | 'passwordHasher'>>;

/**
 * Node / Docker 单进程应用：装配 Node 适配器（本地磁盘附件、Argon2、本地 .dmg），
 * 并在生产模式下托管 dist/client 静态资源与 SPA 回退。
 */
export function createNodeApp(deps: NodeAppDeps) {
  const app = createApp({
    ...deps,
    storage: deps.storage ?? new LocalFsBlobStorage(deps.config.uploadsDir),
    passwordHasher: deps.passwordHasher ?? new Argon2PasswordHasher(),
    desktopRelease: deps.desktopRelease ?? new LocalDesktopReleaseProvider(deps.config.desktopReleasePath),
    realtimeTransport: deps.realtimeTransport ?? 'sse',
  });

  // Production static asset hosting (single-process mode)
  const clientDistDir = path.resolve(process.cwd(), 'dist/client');
  if (fs.existsSync(clientDistDir)) {
    app.use('/*', serveStatic({ root: './dist/client' }));
    app.get('*', (c) => {
      const indexHtml = fs.readFileSync(path.join(clientDistDir, 'index.html'), 'utf8');
      return c.html(indexHtml);
    });
  }

  return app;
}
