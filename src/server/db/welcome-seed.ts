import type { SqlDb } from '../adapters/db/types.js';
import type { UserRole } from '../../shared/types.js';
import { defaultContentCodec } from '../security/content-codec.js';
import { generateId } from '../security/crypto.js';

export const WELCOME_NOTEBOOK_NAME = '我的笔记本';
export const WELCOME_SECTION_NAME = '快速上手';
export const WELCOME_PAGE_TITLE = '欢迎使用 AirNote Cloud 版';

/**
 * 为新创建的用户初始化「我的笔记本 → 快速上手 → 欢迎使用 AirNote Cloud 版」欢迎页。
 * 使用 db.transaction()（嵌套时等价于 SAVEPOINT），支持在已有事务内或独立调用；若该用户已有笔记本则幂等跳过。
 */
export function seedWelcomeWorkspaceForUser(
  db: SqlDb,
  userId: string,
  role: UserRole = 'user',
  now = Date.now(),
): void {
  const existing = db
    .prepare('SELECT 1 FROM notebooks WHERE user_id = ? LIMIT 1')
    .get(userId);
  if (existing) return;

  const nbId = generateId();
  const secId = generateId();
  const pageId = generateId();

  const thirdTaskText =
    role === 'admin'
      ? '在「设置 → 用户管理」中邀请成员，或前往「设置 → 导入/导出」备份 .airnote 数据包'
      : '在「设置 → 外观设置」中自由切换「冰晶晨露 / 星钻夜幕」主题与光效';

  const headingText = '轻盈、私密、多端同步的云端记事本';
  const introText =
    '您的所有笔记、图片附件与全文索引均严格隔离保存于本私有实例，仅本人可见，支持桌面端与移动端实时同步写作。';
  const tipText =
    '小技巧：输入 "/" 唤出斜杠命令菜单；按 ⌘K / Ctrl+K 毫秒级全文检索；右上角支持一键复制内容或导出 Markdown 文档。';
  const task1Text = '三级结构：笔记本 → 分区 → 页面与子页面';
  const task2Text = '在「设置 → 密码与 2FA」中开启双因素动态验证码保护账号';

  const welcomeJson = JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: headingText }],
      },
      {
        type: 'paragraph',
        content: [{ type: 'text', text: introText }],
      },
      {
        type: 'callout',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: tipText }],
          },
        ],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: task1Text }] }],
          },
          {
            type: 'taskItem',
            attrs: { checked: false },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: task2Text }] }],
          },
          {
            type: 'taskItem',
            attrs: { checked: false },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: thirdTaskText }] }],
          },
        ],
      },
    ],
  });

  const welcomeText = [headingText, introText, tipText, task1Text, task2Text, thirdTaskText].join(
    '\n',
  );
  const encoded = defaultContentCodec.encode(welcomeJson, welcomeText);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO notebooks (id, user_id, name, icon, color, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(nbId, userId, WELCOME_NOTEBOOK_NAME, '💎', '#6366F1', now, now);

    db.prepare(
      `INSERT INTO sections (id, user_id, notebook_id, name, color, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(secId, userId, nbId, WELCOME_SECTION_NAME, '#06B6D4', now, now);

    db.prepare(
      `INSERT INTO pages (
         id, user_id, section_id, parent_page_id, title,
         content_json, content_text, encryption_ver,
         is_pinned, is_deleted, sort_order, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 1, 0, 0, ?, ?)`,
    ).run(
      pageId,
      userId,
      secId,
      WELCOME_PAGE_TITLE,
      encoded.contentJson,
      encoded.contentText,
      encoded.encryptionVer,
      now,
      now,
    );

    db.prepare(
      'INSERT INTO pages_fts (page_id, user_id, title, content_text) VALUES (?, ?, ?, ?)',
    ).run(pageId, userId, WELCOME_PAGE_TITLE, welcomeText);

  });
}
