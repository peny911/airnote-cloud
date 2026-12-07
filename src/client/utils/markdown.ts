interface TipTapMark {
  type: string;
  attrs?: Record<string, unknown>;
}

interface TipTapNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: TipTapMark[];
  content?: TipTapNode[];
}

function renderInline(nodes?: TipTapNode[]): string {
  if (!nodes || nodes.length === 0) return '';
  return nodes
    .map((node) => {
      if (node.type === 'hardBreak') return '  \n';
      if (node.type === 'image') {
        const alt = String(node.attrs?.alt ?? '');
        const src = String(node.attrs?.src ?? '');
        return `![${alt}](${src})`;
      }
      if (node.type !== 'text') {
        return renderInline(node.content);
      }

      let out = node.text ?? '';
      const marks = node.marks ?? [];
      for (const mark of marks) {
        switch (mark.type) {
          case 'code':
            out = `\`${out.replace(/`/g, '\\`')}\``;
            break;
          case 'bold':
            out = `**${out}**`;
            break;
          case 'italic':
            out = `*${out}*`;
            break;
          case 'strike':
            out = `~~${out}~~`;
            break;
          case 'underline':
            out = `<u>${out}</u>`;
            break;
          case 'highlight':
            out = `==${out}==`;
            break;
          case 'link': {
            const href = String(mark.attrs?.href ?? '');
            out = href ? `[${out}](${href})` : out;
            break;
          }
          default:
            break;
        }
      }
      return out;
    })
    .join('');
}

function renderListItem(item: TipTapNode, prefix: string, indent: number): string {
  const pad = '  '.repeat(indent);
  const children = item.content ?? [];
  if (children.length === 0) return `${pad}${prefix}`;

  const lines: string[] = [];
  children.forEach((child, index) => {
    if (child.type === 'paragraph') {
      const text = renderInline(child.content);
      lines.push(index === 0 ? `${pad}${prefix}${text}` : `${pad}  ${text}`);
    } else if (
      child.type === 'bulletList' ||
      child.type === 'orderedList' ||
      child.type === 'taskList'
    ) {
      lines.push(renderBlock(child, indent + 1));
    } else {
      const rendered = renderBlock(child, indent + 1);
      if (index === 0) {
        lines.push(`${pad}${prefix}${rendered.trimStart()}`);
      } else {
        lines.push(rendered);
      }
    }
  });
  return lines.join('\n');
}

function renderTable(node: TipTapNode): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return '';

  const matrix: string[][] = rows.map((row) =>
    (row.content ?? []).map((cell) => {
      const cellBlocks = (cell.content ?? []).map((b) => renderInline(b.content)).join('<br>');
      return cellBlocks.replace(/\|/g, '\\|').trim();
    }),
  );

  const colCount = Math.max(...matrix.map((r) => r.length), 1);
  const normalized = matrix.map((r) => {
    const copy = [...r];
    while (copy.length < colCount) copy.push('');
    return copy;
  });

  const header = `| ${normalized[0].join(' | ')} |`;
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const body = normalized.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

function renderBlock(node: TipTapNode, indent = 0): string {
  switch (node.type) {
    case 'paragraph':
      return renderInline(node.content);

    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level ?? 1), 1), 6);
      return `${'#'.repeat(level)} ${renderInline(node.content)}`;
    }

    case 'bulletList':
      return (node.content ?? []).map((item) => renderListItem(item, '- ', indent)).join('\n');

    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, idx) => renderListItem(item, `${start + idx}. `, indent))
        .join('\n');
    }

    case 'taskList':
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked);
          return renderListItem(item, checked ? '- [x] ' : '- [ ] ', indent);
        })
        .join('\n');

    case 'blockquote': {
      const inner = (node.content ?? []).map((c) => renderBlock(c, 0)).join('\n\n');
      return inner
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    }

    case 'callout': {
      const inner = (node.content ?? []).map((c) => renderBlock(c, 0)).join('\n\n');
      const lines = inner.split('\n');
      return lines
        .map((line, i) => (i === 0 ? `> 💎 ${line}` : `> ${line}`))
        .join('\n');
    }

    case 'codeBlock': {
      const lang = String(node.attrs?.language ?? '').trim();
      const code = (node.content ?? []).map((c) => c.text ?? '').join('');
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    }

    case 'table':
      return renderTable(node);

    case 'image': {
      const alt = String(node.attrs?.alt ?? '');
      const src = String(node.attrs?.src ?? '');
      return `![${alt}](${src})`;
    }

    case 'horizontalRule':
      return '---';

    default:
      return (node.content ?? []).map((c) => renderBlock(c, indent)).join('\n\n');
  }
}

export function tiptapJsonToMarkdown(contentJson: string, fallbackText = ''): string {
  if (!contentJson) return fallbackText;
  try {
    const doc = JSON.parse(contentJson) as TipTapNode;
    if (!doc || doc.type !== 'doc' || !Array.isArray(doc.content)) {
      return fallbackText;
    }
    const blocks = doc.content.map((node) => renderBlock(node, 0));
    return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return fallbackText;
  }
}

export function buildPageMarkdownDocument(page: {
  title: string;
  contentJson: string;
  contentText: string;
}): string {
  const title = (page.title || '无标题页面').trim();
  const body = tiptapJsonToMarkdown(page.contentJson, page.contentText);
  return body ? `# ${title}\n\n${body}\n` : `# ${title}\n`;
}

export function sanitizeMarkdownFilename(title: string): string {
  const base = (title || '无标题页面')
    .trim()
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  return `${base || '无标题页面'}.md`;
}

export function downloadTextFile(filename: string, content: string, mimeType = 'text/markdown;charset=utf-8'): void {
  const blob = new Blob([content], { type: mimeType });
  downloadBlob(filename, blob);
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
