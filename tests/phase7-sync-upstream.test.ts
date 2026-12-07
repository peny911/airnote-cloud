import { describe, expect, it } from 'vitest';
// @ts-expect-error -- 纯 ESM 脚本（供 GitHub Actions 直接运行），无类型声明
import { mergeWranglerConfig, parseJsonc, sameConfig } from '../scripts/merge-wrangler-config.mjs';

describe('Phase 7 — sync-upstream wrangler.jsonc merge', () => {
  it('parses JSONC with comments, URLs in strings and trailing commas', () => {
    const parsed = parseJsonc(`{
      // comment
      "url": "https://example.com/a//b", /* block */
      "list": [1, 2,],
    }`);
    expect(parsed).toEqual({ url: 'https://example.com/a//b', list: [1, 2] });
  });

  it('takes upstream as base and keeps only user-owned fields and var values', () => {
    const local = {
      name: 'my-notes',
      compatibility_date: '2025-11-01',
      r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'mine' }],
      migrations: [{ tag: 'v1', new_sqlite_classes: ['AirNoteDurableObject'] }],
      vars: { RECOVERY_CODE_HASH: 'sha256', REMOVED_VAR: 'x' },
    };
    const upstream = {
      name: 'airnote-cloud',
      compatibility_date: '2026-01-15',
      migrations: [
        { tag: 'v1', new_sqlite_classes: ['AirNoteDurableObject'] },
        { tag: 'v2', renamed_classes: [] },
      ],
      vars: { RECOVERY_CODE_HASH: 'pbkdf2', NEW_VAR: 'y' },
    };
    expect(mergeWranglerConfig(local, upstream)).toEqual({
      name: 'my-notes',
      compatibility_date: '2026-01-15',
      r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'mine' }],
      migrations: upstream.migrations,
      vars: { RECOVERY_CODE_HASH: 'sha256', NEW_VAR: 'y' },
    });
  });

  it('detects when the merged config equals upstream so the upstream file (with comments) is kept', () => {
    const upstream = { name: 'airnote-cloud', vars: { A: '1', B: '2' }, migrations: [{ tag: 'v1' }] };
    const unchanged = mergeWranglerConfig({ name: 'airnote-cloud', vars: { B: '2', A: '1' } }, upstream);
    expect(sameConfig(unchanged, upstream)).toBe(true);
    const renamed = mergeWranglerConfig({ name: 'my-notes' }, upstream);
    expect(sameConfig(renamed, upstream)).toBe(false);
    const withR2 = mergeWranglerConfig({ name: 'airnote-cloud', r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'x' }] }, upstream);
    expect(sameConfig(withR2, upstream)).toBe(false);
  });

  it('parses the real wrangler.jsonc of this repository', async () => {
    const fs = await import('node:fs');
    const cfg = parseJsonc(fs.readFileSync('wrangler.jsonc', 'utf8'));
    expect(cfg.durable_objects.bindings[0].class_name).toBe('AirNoteDurableObject');
    expect(cfg.assets.run_worker_first).toEqual(['/api/*']);
  });
});
