#!/usr/bin/env node
/**
 * 上游同步时合并 wrangler.jsonc：以上游配置为准（migrations / compatibility_date / assets / 绑定结构等
 * 必须随上游更新），仅保留使用者仓库中的个人化字段。
 *
 * 用法：node scripts/merge-wrangler-config.mjs <本地旧 wrangler.jsonc> <上游 wrangler.jsonc（将被覆盖写入）>
 * 仅依赖 Node 内置模块，可直接在 GitHub Actions runner 上运行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 保留使用者的值（若本地存在） */
export const USER_OWNED_KEYS = ['name', 'account_id', 'routes', 'route', 'workers_dev', 'r2_buckets'];

export function stripJsonComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  // 去掉尾随逗号
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function parseJsonc(text) {
  return JSON.parse(stripJsonComments(text));
}

/** 键顺序无关的深度比较（用于判断合并结果是否与上游配置完全一致）。 */
export function sameConfig(a, b) {
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
        : v;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export function mergeWranglerConfig(local, upstream) {
  const merged = { ...upstream };
  for (const key of USER_OWNED_KEYS) {
    if (local[key] !== undefined) merged[key] = local[key];
  }
  // vars：以上游为底，保留使用者改过的值；上游删除的变量不再保留
  if (upstream.vars || local.vars) {
    const vars = { ...(upstream.vars ?? {}) };
    for (const [k, v] of Object.entries(local.vars ?? {})) {
      if (k in vars) vars[k] = v;
    }
    merged.vars = vars;
  }
  return merged;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [localPath, upstreamPath] = process.argv.slice(2);
  if (!localPath || !upstreamPath) {
    console.error('usage: merge-wrangler-config.mjs <local> <upstream>');
    process.exit(2);
  }
  const local = parseJsonc(fs.readFileSync(localPath, 'utf8'));
  const upstream = parseJsonc(fs.readFileSync(upstreamPath, 'utf8'));
  const merged = mergeWranglerConfig(local, upstream);
  if (sameConfig(merged, upstream)) {
    // 没有个人化差异：原样保留上游文件（含注释与可选配置示例）
    console.log('wrangler.jsonc: no user-specific differences; kept upstream file as-is');
    process.exit(0);
  }
  fs.writeFileSync(
    upstreamPath,
    `// 由 .github/workflows/sync-upstream.yml 自动合并：以上游配置为准，保留本仓库的 ${USER_OWNED_KEYS.join(' / ')} 与 vars 取值\n${JSON.stringify(merged, null, 2)}\n`,
  );
  console.log('wrangler.jsonc merged; kept user fields:', USER_OWNED_KEYS.filter((k) => local[k] !== undefined).join(', ') || '(none)');
}
