import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { z } from 'zod';

const MAGIC_HEADER = Buffer.from('AIRNOTE_ARCHIVE1', 'ascii'); // 16 bytes
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const APP_ARCHIVE_PEPPER = 'AirNote::ProprietaryBackupEnvelope::v1::2026';

const exportedUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  display_name: z.string().min(1),
  password_hash: z.string().min(1),
  role: z.enum(['admin', 'user']),
  status: z.enum(['active', 'disabled']),
  totp_secret_plain: z.string().nullable().optional(),
  totp_enabled: z.number().int(),
  totp_last_step: z.number().int().nullable().optional(),
  must_change_password: z.number().int(),
  created_at: z.number().int(),
  last_login_at: z.number().int().nullable().optional(),
});

const exportedRecoveryCodeSchema = z.object({
  id: z.string().min(1),
  user_id: z.string().min(1),
  code_hash: z.string().min(1),
  used_at: z.number().int().nullable().optional(),
});

const exportedNotebookSchema = z.object({
  id: z.string().min(1),
  user_id: z.string().min(1),
  name: z.string(),
  icon: z.string(),
  color: z.string(),
  sort_order: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

const exportedSectionSchema = z.object({
  id: z.string().min(1),
  user_id: z.string().min(1),
  notebook_id: z.string().min(1),
  name: z.string(),
  color: z.string(),
  sort_order: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

const exportedPageSchema = z.object({
  id: z.string().min(1),
  user_id: z.string().min(1),
  section_id: z.string().min(1),
  parent_page_id: z.string().nullable().optional(),
  title: z.string(),
  content_json: z.string(),
  content_text: z.string(),
  encryption_ver: z.number().int(),
  is_pinned: z.number().int(),
  is_deleted: z.number().int(),
  sort_order: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

const exportedAttachmentSchema = z.object({
  id: z.string().min(1),
  user_id: z.string().min(1),
  page_id: z.string().min(1),
  filename: z.string(),
  mime_type: z.string(),
  size_bytes: z.number().int(),
  storage_path: z.string(),
  created_at: z.number().int(),
});

const exportedAuditLogSchema = z.object({
  id: z.string().min(1),
  actor_id: z.string().nullable().optional(),
  action: z.string(),
  target_info: z.string().nullable().optional(),
  ip_address: z.string().nullable().optional(),
  created_at: z.number().int(),
});

const exportedFileSchema = z.object({
  storagePath: z.string().min(1),
  dataBase64: z.string(),
  /** 分卷导出时附带，用于在目标实例按附件 ID 定位归属（合并导入会重映射 storage_path） */
  attachmentId: z.string().min(1).optional(),
});

/**
 * 分卷信息（v0.4+）：附件总量超过单包上限（Cloudflare 默认 30 MB）时，
 * 第 1 卷为 kind=data（全部表、无附件），后续卷为 kind=files（仅附件二进制）。
 * 缺省表示传统整包备份。
 */
const archiveVolumeSchema = z.object({
  index: z.number().int().min(1),
  total: z.number().int().min(1),
  kind: z.enum(['data', 'files']),
  setId: z.string().min(1),
});

export const airNoteArchivePayloadSchema = z.object({
  format: z.literal('airnote-archive'),
  version: z.literal(1),
  exportedAt: z.number().int(),
  tables: z.object({
    users: z.array(exportedUserSchema),
    recovery_codes: z.array(exportedRecoveryCodeSchema),
    notebooks: z.array(exportedNotebookSchema),
    sections: z.array(exportedSectionSchema),
    pages: z.array(exportedPageSchema),
    attachments: z.array(exportedAttachmentSchema),
    audit_logs: z.array(exportedAuditLogSchema),
  }),
  files: z.array(exportedFileSchema),
  volume: archiveVolumeSchema.optional(),
});

export type AirNoteArchivePayload = z.infer<typeof airNoteArchivePayloadSchema>;

function deriveArchiveKey(salt: Buffer): Buffer {
  return crypto.scryptSync(APP_ARCHIVE_PEPPER, salt, 32, { N: 16384, r: 8, p: 1 });
}

export function encodeAirNoteArchive(payload: AirNoteArchivePayload): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const compressed = zlib.gzipSync(jsonBuf, { level: 6 });

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveArchiveKey(salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC_HEADER);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([MAGIC_HEADER, salt, iv, authTag, encrypted]);
}

export function decodeAirNoteArchive(raw: Buffer): AirNoteArchivePayload {
  const minHeaderLen = MAGIC_HEADER.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (raw.length <= minHeaderLen) {
    throw new Error('文件格式无效，仅支持 AirNote 专用备份文件 (.airnote)');
  }

  const header = raw.subarray(0, MAGIC_HEADER.length);
  if (!header.equals(MAGIC_HEADER)) {
    throw new Error('文件格式不受支持，请选择有效的 AirNote 专用导出文件 (.airnote)');
  }

  let offset = MAGIC_HEADER.length;
  const salt = raw.subarray(offset, offset + SALT_BYTES);
  offset += SALT_BYTES;
  const iv = raw.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const authTag = raw.subarray(offset, offset + TAG_BYTES);
  offset += TAG_BYTES;
  const ciphertext = raw.subarray(offset);

  const key = deriveArchiveKey(salt);
  let compressed: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(MAGIC_HEADER);
    decipher.setAuthTag(authTag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('备份文件校验失败，文件可能已损坏或非本应用导出格式');
  }

  let jsonStr: string;
  try {
    jsonStr = zlib.gunzipSync(compressed).toString('utf8');
  } catch {
    throw new Error('备份文件解压失败，文件可能已损坏');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(jsonStr);
  } catch {
    throw new Error('备份文件内容格式无效');
  }

  const validated = airNoteArchivePayloadSchema.safeParse(parsedRaw);
  if (!validated.success) {
    throw new Error('备份数据结构校验不通过，请确认文件由 AirNote 导出');
  }

  return validated.data;
}
