/**
 * 不依赖 node:path 的轻量路径工具（Node 与 Workers 共用）。
 * 行为与 POSIX path.basename / path.extname 保持一致，同时把反斜杠视为分隔符。
 */
export function basenameLite(raw: string): string {
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

export function extnameLite(raw: string): string {
  const base = basenameLite(raw);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx) : '';
}
