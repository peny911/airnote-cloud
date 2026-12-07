import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * 在真实 workerd（Miniflare）+ SQLite Durable Object 中运行的测试。
 * 运行前需先 `npm run build:client`（wrangler.jsonc 的 assets 目录必须存在）。
 * 每个测试文件拥有隔离的 DO 存储，不会触碰 data/ 目录。
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          NODE_ENV: 'test',
          // 让分卷导出在测试中以小体积触发
          MAX_BACKUP_ATTACHMENT_MB: '1',
        },
      },
    }),
  ],
  test: {
    include: ['tests/workers/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
