import { Hono } from 'hono';
import type { AuditLogItem } from '../../shared/types.js';
import {
  adminCreateUserSchema,
  adminImportOverwriteFieldsSchema,
  adminUpdateStatusSchema,
  auditLogsQuerySchema,
} from '../../shared/validators.js';
import { buildStoragePath, storagePathOwner } from '../adapters/storage/types.js';
import { type AppDeps, type AppEnv, type UserRow, jsonError, mapUserRow } from '../context.js';
import { seedWelcomeWorkspaceForUser } from '../db/welcome-seed.js';
import { requireAdmin } from '../middleware/admin.js';
import { clearSessionCookie, createRequireAuth } from '../middleware/auth.js';
import { writeAuditLog } from '../security/audit.js';
import {
  BACKUP_VOLUMES_REQUIRED,
  planAttachmentVolumes,
  resolveVolumeLimit,
  volumeSetId,
} from '../security/backup-volumes.js';
import {
  type AirNoteArchivePayload,
  decodeAirNoteArchive,
  encodeAirNoteArchive,
} from '../security/backup-archive.js';
import { decryptSecret, encryptSecret, generateId } from '../security/crypto.js';
import { generateTemporaryPassword } from '../security/password.js';
import { matchRecoveryCode, verifyTotpCode } from '../security/totp.js';

interface AuditJoinRow {
  id: string;
  actor_id: string | null;
  actor_username: string | null;
  actor_display_name: string | null;
  action: string;
  target_info: string | null;
  ip_address: string | null;
  created_at: number;
}

/**
 * 管理员成员控制台路由：
 * 严格限定仅管理成员账号生命周期与安全审计日志，不提供任何读取、统计或访问他人笔记的接口。
 */
export function createAdminRoutes(deps: AppDeps): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  const requireAuth = createRequireAuth(deps);

  router.use('*', requireAuth, requireAdmin);

  // GET /api/admin/users
  router.get('/users', async (c) => {
    const rows = deps.db
      .prepare(
        `SELECT id, username, display_name, password_hash, role, status,
                totp_secret_enc, totp_enabled, totp_last_step, must_change_password,
                created_at, last_login_at
         FROM users
         ORDER BY created_at ASC`,
      )
      .all() as unknown as UserRow[];

    return c.json({
      users: rows.map(mapUserRow),
    });
  });

  // POST /api/admin/users
  router.post('/users', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = adminCreateUserSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message || '用户信息格式不正确',
      );
    }

    const { username, displayName, role } = parsed.data;
    const existing = deps.db
      .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)')
      .get(username);
    if (existing) {
      return jsonError(c, 409, 'USERNAME_EXISTS', '该登录账号已存在');
    }

    const temporaryPassword = generateTemporaryPassword(16);
    const passwordHash = await deps.passwordHasher.hash(temporaryPassword);
    const id = generateId();
    const now = Date.now();

    deps.db.transaction(() => {
      deps.db
        .prepare(
          `INSERT INTO users (
             id, username, display_name, password_hash, role, status,
             totp_enabled, must_change_password, created_at
           ) VALUES (?, ?, ?, ?, ?, 'active', 0, 1, ?)`,
        )
        .run(id, username, displayName, passwordHash, role, now);

      seedWelcomeWorkspaceForUser(deps.db, id, role, now);
    });

    const admin = c.get('user');
    writeAuditLog(deps.db, {
      actorId: admin.id,
      action: 'admin_create_user',
      targetInfo: `userId=${id} username=${username} role=${role}`,
      ipAddress: c.get('clientIp'),
    });

    const created = deps.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as UserRow;
    return c.json(
      {
        user: mapUserRow(created),
        temporaryPassword,
      },
      201,
    );
  });

  // PATCH /api/admin/users/:id/status
  router.patch('/users/:id/status', async (c) => {
    const targetId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = adminUpdateStatusSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, 'VALIDATION_ERROR', '无效的账号状态');
    }

    const admin = c.get('user');
    if (targetId === admin.id && parsed.data.status === 'disabled') {
      return jsonError(c, 400, 'CANNOT_DISABLE_SELF', '不能停用当前登录的管理员自身账号');
    }

    const target = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow | undefined;
    if (!target) {
      return jsonError(c, 404, 'USER_NOT_FOUND', '目标成员不存在');
    }

    deps.db.transaction(() => {
      deps.db.prepare('UPDATE users SET status = ? WHERE id = ?').run(parsed.data.status, targetId);
      if (parsed.data.status === 'disabled') {
        // Immediately revoke all active sessions and pending login challenges
        deps.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
        deps.db.prepare('DELETE FROM auth_challenges WHERE user_id = ?').run(targetId);
      }
    });

    if (parsed.data.status === 'disabled') {
      deps.eventHub?.disconnectUser(targetId);
    }

    writeAuditLog(deps.db, {
      actorId: admin.id,
      action: parsed.data.status === 'disabled' ? 'admin_disable_user' : 'admin_enable_user',
      targetInfo: `userId=${targetId} username=${target.username}`,
      ipAddress: c.get('clientIp'),
    });

    const updated = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow;
    return c.json({ user: mapUserRow(updated) });
  });

  // POST /api/admin/users/:id/reset-password
  router.post('/users/:id/reset-password', async (c) => {
    const targetId = c.req.param('id');
    const target = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow | undefined;
    if (!target) {
      return jsonError(c, 404, 'USER_NOT_FOUND', '目标成员不存在');
    }

    const temporaryPassword = generateTemporaryPassword(16);
    const passwordHash = await deps.passwordHasher.hash(temporaryPassword);

    deps.db.transaction(() => {
      deps.db
        .prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(passwordHash, targetId);
      deps.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
      deps.db.prepare('DELETE FROM auth_challenges WHERE user_id = ?').run(targetId);
    });

    deps.eventHub?.disconnectUser(targetId);

    const admin = c.get('user');
    writeAuditLog(deps.db, {
      actorId: admin.id,
      action: 'admin_reset_password',
      targetInfo: `userId=${targetId} username=${target.username}`,
      ipAddress: c.get('clientIp'),
    });

    return c.json({ temporaryPassword });
  });

  // POST /api/admin/users/:id/reset-2fa
  router.post('/users/:id/reset-2fa', async (c) => {
    const targetId = c.req.param('id');
    const target = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow | undefined;
    if (!target) {
      return jsonError(c, 404, 'USER_NOT_FOUND', '目标成员不存在');
    }

    deps.db.transaction(() => {
      deps.db
        .prepare(
          'UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = ?',
        )
        .run(targetId);
      deps.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(targetId);
      deps.db.prepare('DELETE FROM auth_challenges WHERE user_id = ?').run(targetId);
    });

    const admin = c.get('user');
    writeAuditLog(deps.db, {
      actorId: admin.id,
      action: 'admin_reset_2fa',
      targetInfo: `userId=${targetId} username=${target.username}`,
      ipAddress: c.get('clientIp'),
    });

    const updated = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow;
    return c.json({ user: mapUserRow(updated) });
  });

  // DELETE /api/admin/users/:id — 永久删除成员账号及其所有数据
  router.delete('/users/:id', async (c) => {
    const targetId = c.req.param('id');
    const admin = c.get('user');
    if (targetId === admin.id) {
      return jsonError(c, 400, 'CANNOT_DELETE_SELF', '不能删除当前登录的管理员自身账号');
    }

    const target = deps.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as UserRow | undefined;
    if (!target) {
      return jsonError(c, 404, 'USER_NOT_FOUND', '目标成员不存在');
    }

    deps.db.transaction(() => {
      // Remove FTS5 entries explicitly (virtual table does not participate in FK cascade)
      deps.db.prepare('DELETE FROM pages_fts WHERE user_id = ?').run(targetId);
      // Cascades to sessions, recovery_codes, auth_challenges, notebooks, sections, pages, attachments
      deps.db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    });

    deps.eventHub?.disconnectUser(targetId);

    // Remove user's isolated attachment blobs
    await deps.storage.deleteUserAll(targetId);

    writeAuditLog(deps.db, {
      actorId: admin.id,
      action: 'admin_delete_user',
      targetInfo: `userId=${targetId} username=${target.username}`,
      ipAddress: c.get('clientIp'),
    });

    return c.json({ ok: true });
  });

  // GET /api/admin/data/export — 导出全量应用专用备份文件 (.airnote)
  router.get('/data/export', async (c) => {
    const admin = c.get('user');

    const rawUsers = deps.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as unknown as UserRow[];
    const users = rawUsers.map((u) => {
      let totpSecretPlain: string | null = null;
      if (u.totp_secret_enc) {
        try {
          totpSecretPlain = decryptSecret(u.totp_secret_enc, deps.config.masterKey);
        } catch {
          totpSecretPlain = null;
        }
      }
      return {
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        password_hash: u.password_hash,
        role: u.role,
        status: u.status,
        totp_secret_plain: totpSecretPlain,
        totp_enabled: u.totp_enabled,
        totp_last_step: u.totp_last_step,
        must_change_password: u.must_change_password,
        created_at: u.created_at,
        last_login_at: u.last_login_at,
      };
    });

    const recoveryCodes = deps.db
      .prepare('SELECT id, user_id, code_hash, used_at FROM recovery_codes')
      .all() as unknown as AirNoteArchivePayload['tables']['recovery_codes'];
    const notebooks = deps.db
      .prepare('SELECT * FROM notebooks ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as AirNoteArchivePayload['tables']['notebooks'];
    const sections = deps.db
      .prepare('SELECT * FROM sections ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as AirNoteArchivePayload['tables']['sections'];
    const pages = deps.db
      .prepare('SELECT * FROM pages ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as AirNoteArchivePayload['tables']['pages'];
    const attachments = deps.db
      .prepare('SELECT * FROM attachments ORDER BY created_at ASC')
      .all() as unknown as AirNoteArchivePayload['tables']['attachments'];
    const auditLogs = deps.db
      .prepare('SELECT * FROM audit_logs ORDER BY created_at ASC')
      .all() as unknown as AirNoteArchivePayload['tables']['audit_logs'];

    const readFiles = async (
      list: typeof attachments,
      withAttachmentId: boolean,
    ): Promise<AirNoteArchivePayload['files']> => {
      const out: AirNoteArchivePayload['files'] = [];
      for (const att of list) {
        try {
          const data = await deps.storage.get(att.user_id, att.storage_path);
          if (data) {
            out.push({
              storagePath: att.storage_path,
              dataBase64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
              ...(withAttachmentId ? { attachmentId: att.id } : {}),
            });
          }
        } catch {
          // skip unreadable file
        }
      }
      return out;
    };

    // 分卷导出：附件总量超过单包上限时（Cloudflare 默认 30 MB，避免 128 MB 内存 OOM），
    // 第 1 卷只含数据表，第 2..N 卷按体积切分附件，保证任意体积的实例都能完整迁出。
    const volumeLimit = resolveVolumeLimit(c.req.query('splitMb'), deps.config.maxBackupAttachmentBytes);
    const totalAttachmentBytes = attachments.reduce((sum, a) => sum + a.size_bytes, 0);
    const volumeParam = c.req.query('volume');
    let volume: AirNoteArchivePayload['volume'];
    let tables: AirNoteArchivePayload['tables'] = {
      users,
      recovery_codes: recoveryCodes,
      notebooks,
      sections,
      pages,
      attachments,
      audit_logs: auditLogs,
    };
    let files: AirNoteArchivePayload['files'];

    if (volumeLimit !== null && totalAttachmentBytes > volumeLimit) {
      const batches = planAttachmentVolumes(attachments, volumeLimit);
      const total = batches.length + 1;
      const setId = volumeSetId(attachments.map((a) => a.id));
      if (!volumeParam) {
        return jsonError(
          c,
          409,
          BACKUP_VOLUMES_REQUIRED,
          `附件总量约 ${(totalAttachmentBytes / 1024 / 1024).toFixed(1)} MB，超过单个备份包上限，将分为 ${total} 卷导出`,
          { totalVolumes: total, totalAttachmentBytes, volumeLimitBytes: volumeLimit },
        );
      }
      const index = Number(volumeParam);
      if (!Number.isInteger(index) || index < 1 || index > total) {
        return jsonError(c, 400, 'VALIDATION_ERROR', `分卷序号无效（共 ${total} 卷）`);
      }
      if (index === 1) {
        volume = { index, total, kind: 'data', setId };
        files = [];
      } else {
        volume = { index, total, kind: 'files', setId };
        tables = {
          users: [],
          recovery_codes: [],
          notebooks: [],
          sections: [],
          pages: [],
          attachments: [],
          audit_logs: [],
        };
        files = await readFiles(batches[index - 2], true);
      }
    } else {
      files = await readFiles(attachments, false);
    }

    const payload: AirNoteArchivePayload = {
      format: 'airnote-archive',
      version: 1,
      exportedAt: Date.now(),
      tables,
      files,
      ...(volume ? { volume } : {}),
    };

    const archiveBuf = encodeAirNoteArchive(payload);

    if (!volume || volume.index === 1) {
      writeAuditLog(deps.db, {
        actorId: admin.id,
        action: 'admin_export_data',
        targetInfo: volume
          ? `users=${users.length} pages=${pages.length} volumes=${volume.total}`
          : `users=${users.length} pages=${pages.length} files=${files.length}`,
        ipAddress: c.get('clientIp'),
      });
    }

    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace('T', '-')
      .slice(0, 15);
    const pad = (n: number) => String(n).padStart(2, '0');
    const filename = volume
      ? `airnote-backup-${stamp}-${volume.setId.slice(0, 6)}-part${pad(volume.index)}of${pad(volume.total)}.airnote`
      : `airnote-backup-${stamp}.airnote`;

    return new Response(new Uint8Array(archiveBuf), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  // POST /api/admin/data/import — 导入应用专用备份文件 (.airnote)
  router.post('/data/import', async (c) => {
    const admin = c.get('user');
    const form = await c.req.formData().catch(() => null);
    if (!form) {
      return jsonError(c, 400, 'VALIDATION_ERROR', '请使用表单上传 AirNote 专用备份文件');
    }

    const fileEntry = form.get('file');
    if (!(fileEntry instanceof File)) {
      return jsonError(c, 400, 'VALIDATION_ERROR', '请选择要导入的 .airnote 文件');
    }

    const modeRaw = String(form.get('mode') ?? 'merge');
    if (modeRaw !== 'merge' && modeRaw !== 'overwrite') {
      return jsonError(c, 400, 'VALIDATION_ERROR', '无效的导入模式');
    }

    const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
    if (fileEntry.size <= 0 || fileEntry.size > MAX_BACKUP_BYTES) {
      return jsonError(c, 400, 'VALIDATION_ERROR', '备份文件大小无效或超过 200MB 限制');
    }

    const rawBuf = Buffer.from(await fileEntry.arrayBuffer());
    let archive: AirNoteArchivePayload;
    try {
      archive = decodeAirNoteArchive(rawBuf);
    } catch (err) {
      return jsonError(
        c,
        400,
        'INVALID_BACKUP_FILE',
        err instanceof Error ? err.message : '备份文件解析失败',
      );
    }

    const safeWriteFile = async (relPath: string, dataBase64: string) => {
      const owner = storagePathOwner(relPath);
      if (!owner) return;
      try {
        await deps.storage.put(owner, relPath, new Uint8Array(Buffer.from(dataBase64, 'base64')));
      } catch {
        // skip invalid path / write failure
      }
    };

    // 附件分卷（kind=files）：只为目标实例中已存在、且二进制缺失的附件补写数据，
    // 不覆盖已有附件、不修改任何数据表，因此无需 2FA，可在数据卷导入后依次上传。
    if (archive.volume?.kind === 'files') {
      let written = 0;
      let skipped = 0;
      for (const f of archive.files) {
        const row = f.attachmentId
          ? (deps.db
              .prepare('SELECT user_id, storage_path FROM attachments WHERE id = ?')
              .get(f.attachmentId) as { user_id: string; storage_path: string } | undefined)
          : undefined;
        if (!row || (await deps.storage.get(row.user_id, row.storage_path))) {
          skipped += 1;
          continue;
        }
        try {
          await deps.storage.put(row.user_id, row.storage_path, new Uint8Array(Buffer.from(f.dataBase64, 'base64')));
          written += 1;
        } catch {
          skipped += 1;
        }
      }
      writeAuditLog(deps.db, {
        actorId: admin.id,
        action: 'admin_import_attachments',
        targetInfo: `volume=${archive.volume.index}/${archive.volume.total} written=${written} skipped=${skipped}`,
        ipAddress: c.get('clientIp'),
      });
      return c.json({
        ok: true,
        mode: 'attachments',
        requiresRelogin: false,
        stats: { users: 0, notebooks: 0, sections: 0, pages: 0, attachments: written },
        volume: { index: archive.volume.index, total: archive.volume.total, kind: 'files' },
      });
    }

    if (modeRaw === 'overwrite') {
      // 覆盖导入属于高危初始化操作，必须校验当前管理员 2FA
      const adminRow = deps.db
        .prepare('SELECT * FROM users WHERE id = ?')
        .get(admin.id) as unknown as UserRow | undefined;
      if (!adminRow || adminRow.totp_enabled !== 1 || !adminRow.totp_secret_enc) {
        return jsonError(
          c,
          403,
          'ADMIN_2FA_REQUIRED',
          '覆盖导入属于高危初始化操作，请先在「安全与 2FA 设置」中开启双因素认证 (2FA)',
        );
      }

      const parsedFields = adminImportOverwriteFieldsSchema.safeParse({
        totpCode: String(form.get('totpCode') ?? ''),
        isRecoveryCode: String(form.get('isRecoveryCode') ?? 'false') === 'true',
        newAdminUsername: String(form.get('newAdminUsername') ?? ''),
        newAdminDisplayName: String(form.get('newAdminDisplayName') ?? ''),
        newAdminPassword: String(form.get('newAdminPassword') ?? ''),
      });
      if (!parsedFields.success) {
        return jsonError(
          c,
          400,
          'VALIDATION_ERROR',
          parsedFields.error.issues[0]?.message || '请完整填写 2FA 验证码及新管理员信息',
        );
      }

      const {
        totpCode,
        isRecoveryCode,
        newAdminUsername,
        newAdminDisplayName,
        newAdminPassword,
      } = parsedFields.data;

      if (isRecoveryCode) {
        const candidates = deps.db
          .prepare('SELECT id, code_hash FROM recovery_codes WHERE user_id = ? AND used_at IS NULL')
          .all(admin.id) as unknown as Array<{ id: string; code_hash: string }>;
        const matchedId = await matchRecoveryCode(deps.passwordHasher, totpCode, candidates);
        if (!matchedId) {
          writeAuditLog(deps.db, {
            actorId: admin.id,
            action: '2fa_failed',
            targetInfo: 'overwrite_import_recovery_code',
            ipAddress: c.get('clientIp'),
          });
          return jsonError(c, 401, 'INVALID_2FA_CODE', '备用恢复码无效或已被使用');
        }
        deps.db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ?').run(Date.now(), matchedId);
      } else {
        const secretBase32 = decryptSecret(adminRow.totp_secret_enc, deps.config.masterKey);
        const verify = verifyTotpCode(
          adminRow.username,
          secretBase32,
          totpCode,
          adminRow.totp_last_step,
        );
        if (!verify.valid) {
          writeAuditLog(deps.db, {
            actorId: admin.id,
            action: verify.replayed ? '2fa_replay_blocked' : '2fa_failed',
            targetInfo: 'overwrite_import_totp',
            ipAddress: c.get('clientIp'),
          });
          return jsonError(
            c,
            401,
            verify.replayed ? 'TOTP_REPLAYED' : 'INVALID_2FA_CODE',
            verify.replayed
              ? '该动态验证码已使用，请等待下一组 6 位验证码'
              : '6 位动态验证码不正确，请重试',
          );
        }
        if (verify.step !== undefined) {
          deps.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(verify.step, admin.id);
        }
      }

      const newAdminPasswordHash = await deps.passwordHasher.hash(newAdminPassword);
      const now = Date.now();

      deps.db.transaction(() => {
        // Clear all existing data
        deps.db.exec('DELETE FROM pages_fts');
        deps.db.exec('DELETE FROM attachments');
        deps.db.exec('DELETE FROM pages');
        deps.db.exec('DELETE FROM sections');
        deps.db.exec('DELETE FROM notebooks');
        deps.db.exec('DELETE FROM audit_logs');
        deps.db.exec('DELETE FROM auth_challenges');
        deps.db.exec('DELETE FROM recovery_codes');
        deps.db.exec('DELETE FROM sessions');
        deps.db.exec('DELETE FROM users');

        const insertUser = deps.db.prepare(
          `INSERT INTO users (
             id, username, display_name, password_hash, role, status,
             totp_secret_enc, totp_enabled, totp_last_step, must_change_password,
             created_at, last_login_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const u of archive.tables.users) {
          const totpSecretEnc = u.totp_secret_plain
            ? encryptSecret(u.totp_secret_plain, deps.config.masterKey)
            : null;
          const totpEnabled = totpSecretEnc ? u.totp_enabled : 0;
          insertUser.run(
            u.id,
            u.username,
            u.display_name,
            u.password_hash,
            u.role,
            u.status,
            totpSecretEnc,
            totpEnabled,
            u.totp_last_step ?? null,
            u.must_change_password,
            u.created_at,
            u.last_login_at ?? null,
          );
        }

        const insertRecovery = deps.db.prepare(
          'INSERT INTO recovery_codes (id, user_id, code_hash, used_at) VALUES (?, ?, ?, ?)',
        );
        for (const rc of archive.tables.recovery_codes) {
          insertRecovery.run(rc.id, rc.user_id, rc.code_hash, rc.used_at ?? null);
        }

        const insertNb = deps.db.prepare(
          `INSERT INTO notebooks (id, user_id, name, icon, color, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const nb of archive.tables.notebooks) {
          insertNb.run(nb.id, nb.user_id, nb.name, nb.icon, nb.color, nb.sort_order, nb.created_at, nb.updated_at);
        }

        const insertSec = deps.db.prepare(
          `INSERT INTO sections (id, user_id, notebook_id, name, color, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const sec of archive.tables.sections) {
          insertSec.run(
            sec.id,
            sec.user_id,
            sec.notebook_id,
            sec.name,
            sec.color,
            sec.sort_order,
            sec.created_at,
            sec.updated_at,
          );
        }

        // Two-pass insert for pages so parent_page_id self-reference FK never fails
        const insertPage = deps.db.prepare(
          `INSERT INTO pages (
             id, user_id, section_id, parent_page_id, title,
             content_json, content_text, encryption_ver,
             is_pinned, is_deleted, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const pageIdSet = new Set(archive.tables.pages.map((p) => p.id));
        for (const p of archive.tables.pages) {
          insertPage.run(
            p.id,
            p.user_id,
            p.section_id,
            p.title,
            p.content_json,
            p.content_text,
            p.encryption_ver,
            p.is_pinned,
            p.is_deleted,
            p.sort_order,
            p.created_at,
            p.updated_at,
          );
        }
        const updateParent = deps.db.prepare('UPDATE pages SET parent_page_id = ? WHERE id = ?');
        for (const p of archive.tables.pages) {
          if (p.parent_page_id && pageIdSet.has(p.parent_page_id)) {
            updateParent.run(p.parent_page_id, p.id);
          }
        }

        const insertFts = deps.db.prepare(
          'INSERT INTO pages_fts (page_id, user_id, title, content_text) VALUES (?, ?, ?, ?)',
        );
        for (const p of archive.tables.pages) {
          if (p.is_deleted === 0) {
            insertFts.run(p.id, p.user_id, p.title, p.content_text);
          }
        }

        const insertAtt = deps.db.prepare(
          `INSERT INTO attachments (id, user_id, page_id, filename, mime_type, size_bytes, storage_path, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const att of archive.tables.attachments) {
          insertAtt.run(
            att.id,
            att.user_id,
            att.page_id,
            att.filename,
            att.mime_type,
            att.size_bytes,
            att.storage_path,
            att.created_at,
          );
        }

        const userIdSet = new Set(archive.tables.users.map((u) => u.id));
        const insertAudit = deps.db.prepare(
          `INSERT INTO audit_logs (id, actor_id, action, target_info, ip_address, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const log of archive.tables.audit_logs) {
          const safeActorId = log.actor_id && userIdSet.has(log.actor_id) ? log.actor_id : null;
          insertAudit.run(
            log.id,
            safeActorId,
            log.action,
            log.target_info ?? null,
            log.ip_address ?? null,
            log.created_at,
          );
        }

        // Upsert the new administrator account
        const existingMatchingAdmin = deps.db
          .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)')
          .get(newAdminUsername) as { id: string } | undefined;

        let newAdminId: string;
        if (existingMatchingAdmin) {
          newAdminId = existingMatchingAdmin.id;
          deps.db
            .prepare(
              `UPDATE users
               SET username = ?, display_name = ?, password_hash = ?, role = 'admin',
                   status = 'active', totp_enabled = 0, totp_secret_enc = NULL,
                   totp_last_step = NULL, must_change_password = 0
               WHERE id = ?`,
            )
            .run(newAdminUsername, newAdminDisplayName, newAdminPasswordHash, newAdminId);
          deps.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(newAdminId);
        } else {
          newAdminId = generateId();
          insertUser.run(
            newAdminId,
            newAdminUsername,
            newAdminDisplayName,
            newAdminPasswordHash,
            'admin',
            'active',
            null,
            0,
            null,
            0,
            now,
            null,
          );
        }

        writeAuditLog(deps.db, {
          actorId: newAdminId,
          action: 'admin_import_overwrite',
          targetInfo: `newAdmin=${newAdminUsername} users=${archive.tables.users.length} pages=${archive.tables.pages.length}`,
          ipAddress: c.get('clientIp'),
        });

      });

      // Replace attachment blobs
      await deps.storage.clearAll();
      for (const f of archive.files) {
        await safeWriteFile(f.storagePath, f.dataBase64);
      }

      clearSessionCookie(c, deps.config);

      return c.json({
        ok: true,
        mode: 'overwrite',
        ...(archive.volume ? { volume: { index: archive.volume.index, total: archive.volume.total, kind: archive.volume.kind } } : {}),
        requiresRelogin: true,
        stats: {
          users: archive.tables.users.length,
          notebooks: archive.tables.notebooks.length,
          sections: archive.tables.sections.length,
          pages: archive.tables.pages.length,
          attachments: archive.tables.attachments.length,
        },
      });
    }

    // Merge mode: preserve existing data and import missing records safely
    const fileMap = new Map<string, string>();
    for (const f of archive.files) {
      fileMap.set(f.storagePath, f.dataBase64);
    }

    const userIdMap = new Map<string, string>();
    const newlyInsertedUsers = new Set<string>();
    let importedUsers = 0;
    let importedNotebooks = 0;
    let importedSections = 0;
    let importedPages = 0;
    let importedAttachments = 0;
    const filesToWrite: Array<{ storagePath: string; dataBase64: string }> = [];

    deps.db.transaction(() => {
      const insertUser = deps.db.prepare(
        `INSERT OR IGNORE INTO users (
           id, username, display_name, password_hash, role, status,
           totp_secret_enc, totp_enabled, totp_last_step, must_change_password,
           created_at, last_login_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const u of archive.tables.users) {
        const byId = deps.db.prepare('SELECT id FROM users WHERE id = ?').get(u.id) as
          | { id: string }
          | undefined;
        if (byId) {
          userIdMap.set(u.id, byId.id);
          continue;
        }
        const byUsername = deps.db
          .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)')
          .get(u.username) as { id: string } | undefined;
        if (byUsername) {
          userIdMap.set(u.id, byUsername.id);
          continue;
        }
        const totpSecretEnc = u.totp_secret_plain
          ? encryptSecret(u.totp_secret_plain, deps.config.masterKey)
          : null;
        const res = insertUser.run(
          u.id,
          u.username,
          u.display_name,
          u.password_hash,
          u.role,
          u.status,
          totpSecretEnc,
          totpSecretEnc ? u.totp_enabled : 0,
          u.totp_last_step ?? null,
          u.must_change_password,
          u.created_at,
          u.last_login_at ?? null,
        );
        userIdMap.set(u.id, u.id);
        if (Number(res.changes) > 0) {
          importedUsers += 1;
          newlyInsertedUsers.add(u.id);
        }
      }

      const insertRecovery = deps.db.prepare(
        'INSERT OR IGNORE INTO recovery_codes (id, user_id, code_hash, used_at) VALUES (?, ?, ?, ?)',
      );
      for (const rc of archive.tables.recovery_codes) {
        if (newlyInsertedUsers.has(rc.user_id)) {
          insertRecovery.run(rc.id, rc.user_id, rc.code_hash, rc.used_at ?? null);
        }
      }

      const insertNb = deps.db.prepare(
        `INSERT OR IGNORE INTO notebooks (id, user_id, name, icon, color, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const nb of archive.tables.notebooks) {
        const mappedUserId = userIdMap.get(nb.user_id);
        if (!mappedUserId) continue;
        const res = insertNb.run(
          nb.id,
          mappedUserId,
          nb.name,
          nb.icon,
          nb.color,
          nb.sort_order,
          nb.created_at,
          nb.updated_at,
        );
        if (Number(res.changes) > 0) importedNotebooks += 1;
      }

      const insertSec = deps.db.prepare(
        `INSERT OR IGNORE INTO sections (id, user_id, notebook_id, name, color, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const sec of archive.tables.sections) {
        const mappedUserId = userIdMap.get(sec.user_id);
        if (!mappedUserId) continue;
        const nbExists = deps.db.prepare('SELECT id FROM notebooks WHERE id = ?').get(sec.notebook_id);
        if (!nbExists) continue;
        const res = insertSec.run(
          sec.id,
          mappedUserId,
          sec.notebook_id,
          sec.name,
          sec.color,
          sec.sort_order,
          sec.created_at,
          sec.updated_at,
        );
        if (Number(res.changes) > 0) importedSections += 1;
      }

      const insertPage = deps.db.prepare(
        `INSERT OR IGNORE INTO pages (
           id, user_id, section_id, parent_page_id, title,
           content_json, content_text, encryption_ver,
           is_pinned, is_deleted, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const newlyInsertedPageIds = new Set<string>();
      for (const p of archive.tables.pages) {
        const mappedUserId = userIdMap.get(p.user_id);
        if (!mappedUserId) continue;
        const secExists = deps.db.prepare('SELECT id FROM sections WHERE id = ?').get(p.section_id);
        if (!secExists) continue;
        const res = insertPage.run(
          p.id,
          mappedUserId,
          p.section_id,
          p.title,
          p.content_json,
          p.content_text,
          p.encryption_ver,
          p.is_pinned,
          p.is_deleted,
          p.sort_order,
          p.created_at,
          p.updated_at,
        );
        if (Number(res.changes) > 0) {
          importedPages += 1;
          newlyInsertedPageIds.add(p.id);
          if (p.is_deleted === 0) {
            deps.db
              .prepare('INSERT INTO pages_fts (page_id, user_id, title, content_text) VALUES (?, ?, ?, ?)')
              .run(p.id, mappedUserId, p.title, p.content_text);
          }
        }
      }

      const updateParent = deps.db.prepare('UPDATE pages SET parent_page_id = ? WHERE id = ?');
      for (const p of archive.tables.pages) {
        if (newlyInsertedPageIds.has(p.id) && p.parent_page_id) {
          const parentExists = deps.db.prepare('SELECT id FROM pages WHERE id = ?').get(p.parent_page_id);
          if (parentExists) {
            updateParent.run(p.parent_page_id, p.id);
          }
        }
      }

      const insertAtt = deps.db.prepare(
        `INSERT OR IGNORE INTO attachments (id, user_id, page_id, filename, mime_type, size_bytes, storage_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const att of archive.tables.attachments) {
        const mappedUserId = userIdMap.get(att.user_id);
        if (!mappedUserId) continue;
        const pageExists = deps.db.prepare('SELECT id FROM pages WHERE id = ?').get(att.page_id);
        if (!pageExists) continue;
        const mappedStoragePath = buildStoragePath(mappedUserId, att.storage_path);
        const res = insertAtt.run(
          att.id,
          mappedUserId,
          att.page_id,
          att.filename,
          att.mime_type,
          att.size_bytes,
          mappedStoragePath,
          att.created_at,
        );
        if (Number(res.changes) > 0) {
          importedAttachments += 1;
          const b64 = fileMap.get(att.storage_path);
          if (b64) {
            filesToWrite.push({ storagePath: mappedStoragePath, dataBase64: b64 });
          }
        }
      }

      writeAuditLog(deps.db, {
        actorId: admin.id,
        action: 'admin_import_merge',
        targetInfo: `users=${importedUsers} notebooks=${importedNotebooks} sections=${importedSections} pages=${importedPages}`,
        ipAddress: c.get('clientIp'),
      });
    });

    for (const f of filesToWrite) {
      await safeWriteFile(f.storagePath, f.dataBase64);
    }

    return c.json({
      ok: true,
      mode: 'merge',
      ...(archive.volume ? { volume: { index: archive.volume.index, total: archive.volume.total, kind: archive.volume.kind } } : {}),
      requiresRelogin: false,
      stats: {
        users: importedUsers,
        notebooks: importedNotebooks,
        sections: importedSections,
        pages: importedPages,
        attachments: importedAttachments,
      },
    });
  });

  // GET /api/admin/audit-logs
  router.get('/audit-logs', async (c) => {
    const parsed = auditLogsQuerySchema.safeParse({
      page: c.req.query('page'),
      pageSize: c.req.query('pageSize'),
      action: c.req.query('action') || undefined,
    });
    if (!parsed.success) {
      return jsonError(c, 400, 'VALIDATION_ERROR', '分页参数不正确');
    }

    const { page, pageSize, action } = parsed.data;
    const offset = (page - 1) * pageSize;

    const whereClause = action ? 'WHERE l.action = ?' : '';
    const countRow = (
      action
        ? deps.db.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs l ${whereClause}`).get(action)
        : deps.db.prepare('SELECT COUNT(*) AS cnt FROM audit_logs').get()
    ) as { cnt: number };

    const sql = `
      SELECT l.id, l.actor_id, u.username AS actor_username, u.display_name AS actor_display_name,
             l.action, l.target_info, l.ip_address, l.created_at
      FROM audit_logs l
      LEFT JOIN users u ON u.id = l.actor_id
      ${whereClause}
      ORDER BY l.created_at DESC
      LIMIT ? OFFSET ?
    `;

    const rows = (
      action
        ? deps.db.prepare(sql).all(action, pageSize, offset)
        : deps.db.prepare(sql).all(pageSize, offset)
    ) as unknown as AuditJoinRow[];

    const items: AuditLogItem[] = rows.map((r) => ({
      id: r.id,
      actorId: r.actor_id,
      actorUsername: r.actor_username,
      actorDisplayName: r.actor_display_name,
      action: r.action,
      targetInfo: r.target_info,
      ipAddress: r.ip_address,
      createdAt: r.created_at,
    }));

    return c.json({
      items,
      total: countRow.cnt,
      page,
      pageSize,
    });
  });

  return router;
}
