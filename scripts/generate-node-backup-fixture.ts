/**
 * 生成「NAS/Docker → Cloudflare」迁移测试夹具：由 Node 侧真实 argon2 哈希构造的 .airnote 备份。
 * 用法：npx tsx scripts/generate-node-backup-fixture.ts
 * 输出：tests/workers/fixtures/node-backup.fixture.ts（仅含测试账号，无任何真实数据）
 */
import fs from 'node:fs';
import { encodeAirNoteArchive, type AirNoteArchivePayload } from '../src/server/security/backup-archive.js';
import { hashPassword } from '../src/server/security/password-argon2.js';

const now = 1_796_000_000_000;
const USER_PASSWORD = 'Nas-User-Pass-1!';
const RECOVERY_CODE = 'ABCD-EFGH';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const ATTACHMENT_TEXT = 'hello from the NAS instance — 来自 NAS 的附件';

const payload: AirNoteArchivePayload = {
  format: 'airnote-archive',
  version: 1,
  exportedAt: now,
  tables: {
    users: [
      {
        id: 'nas-user-1',
        username: 'nasuser',
        display_name: 'NAS 用户',
        password_hash: await hashPassword(USER_PASSWORD),
        role: 'user',
        status: 'active',
        totp_secret_plain: TOTP_SECRET,
        totp_enabled: 1,
        totp_last_step: null,
        must_change_password: 0,
        created_at: now,
        last_login_at: null,
      },
    ],
    recovery_codes: [
      { id: 'rc-1', user_id: 'nas-user-1', code_hash: await hashPassword('ABCDEFGH'), used_at: null },
    ],
    notebooks: [
      { id: 'nb-1', user_id: 'nas-user-1', name: 'NAS 笔记本', icon: '📓', color: '#6366F1', sort_order: 0, created_at: now, updated_at: now },
    ],
    sections: [
      { id: 'sec-1', user_id: 'nas-user-1', notebook_id: 'nb-1', name: '迁移', color: '#6366F1', sort_order: 0, created_at: now, updated_at: now },
    ],
    pages: [
      {
        id: 'page-1', user_id: 'nas-user-1', section_id: 'sec-1', parent_page_id: null, title: '来自 NAS 的页面',
        content_json: '{"type":"doc","content":[]}', content_text: '迁移测试正文', encryption_ver: 0,
        is_pinned: 0, is_deleted: 0, sort_order: 0, created_at: now, updated_at: now,
      },
    ],
    attachments: [
      { id: 'att-1', user_id: 'nas-user-1', page_id: 'page-1', filename: 'nas.txt', mime_type: 'text/plain', size_bytes: Buffer.byteLength(ATTACHMENT_TEXT), storage_path: 'nas-user-1/att-1.txt', created_at: now },
    ],
    audit_logs: [],
  },
  files: [{ storagePath: 'nas-user-1/att-1.txt', dataBase64: Buffer.from(ATTACHMENT_TEXT).toString('base64') }],
};

const archive = encodeAirNoteArchive(payload);
const out = `// 自动生成：npx tsx scripts/generate-node-backup-fixture.ts（请勿手改）
export const NODE_BACKUP_BASE64 = '${archive.toString('base64')}';
export const NODE_USER = { username: 'nasuser', password: ${JSON.stringify(USER_PASSWORD)} };
export const NODE_RECOVERY_CODE = ${JSON.stringify(RECOVERY_CODE)};
export const NODE_TOTP_SECRET = ${JSON.stringify(TOTP_SECRET)};
export const NODE_ATTACHMENT_TEXT = ${JSON.stringify(ATTACHMENT_TEXT)};
`;
fs.writeFileSync('tests/workers/fixtures/node-backup.fixture.ts', out);
console.log('fixture written:', archive.length, 'bytes');
