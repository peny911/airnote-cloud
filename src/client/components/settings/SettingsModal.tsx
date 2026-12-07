import { type ChangeEvent, type FormEvent, type MouseEvent, useCallback, useEffect, useState } from 'react';
import type {
  AdminUserItem,
  AuditLogItem,
  AuthUser,
  BackupVolumesRequiredDetails,
  UserRole,
} from '@shared/types';
import { ApiError, adminApi } from '@client/api/client';
import { BrandLogo } from '@client/components/BrandLogo';
import { SecuritySettingsPanel } from '@client/components/security/SecurityModal';
import { pushAppNotification } from '@client/stores/notifications';
import { burstSparkles } from '@client/utils/effects';
import { downloadBlob } from '@client/utils/markdown';
import type { ResolvedTheme, ThemeMode } from '@client/utils/theme';

type SettingsTab = 'appearance' | 'security' | 'users' | 'audit' | 'data' | 'about';

interface SettingsModalProps {
  currentUser: AuthUser;
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  softGlow: boolean;
  onSetTheme: (next: ThemeMode, evt?: MouseEvent) => void;
  onSetSoftGlow: (next: boolean, evt?: MouseEvent) => void;
  onUserUpdated: (user: AuthUser) => void;
  onDataImported: () => Promise<void>;
  onRequireRelogin: (message: string) => void;
  onClose: () => void;
  onToast: (message: string) => void;
}

const ACTION_LABELS: Record<string, string> = {
  cli_init_admin: 'CLI 初始化超级管理员',
  web_init_admin: '应用端初始化超级管理员',
  login_success: '密码登录成功',
  login_2fa_success: '2FA 登录成功',
  login_recovery_code_success: '恢复码登录成功',
  login_failed: '登录失败',
  login_blocked_disabled: '停用账号拦截',
  login_rate_limited: '登录限流拦截',
  '2fa_failed': '2FA 校验失败',
  '2fa_replay_blocked': '2FA 重放拦截',
  '2fa_rate_limited': '2FA 限流拦截',
  '2fa_enabled': '开启 2FA',
  '2fa_disabled': '关闭 2FA',
  password_changed: '自主修改密码',
  logout: '退出登录',
  admin_create_user: '管理员创建成员',
  admin_disable_user: '管理员停用成员',
  admin_enable_user: '管理员启用成员',
  admin_delete_user: '管理员删除成员',
  admin_reset_password: '管理员重置密码',
  admin_reset_2fa: '管理员解绑 2FA',
  admin_export_data: '管理员导出全量数据',
  admin_import_merge: '管理员合并导入数据',
  admin_import_overwrite: '管理员覆盖导入并初始化',
};

function formatTime(ts: number | null): string {
  if (!ts) return '尚未登录';
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SettingsModal({
  currentUser,
  theme,
  resolvedTheme,
  softGlow,
  onSetTheme,
  onSetSoftGlow,
  onUserUpdated,
  onDataImported,
  onRequireRelogin,
  onClose,
  onToast,
}: SettingsModalProps) {
  const isAdmin = currentUser.role === 'admin';
  const [tab, setTab] = useState<SettingsTab>('appearance');

  // Users tab state
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('user');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmUser, setDeleteConfirmUser] = useState<AdminUserItem | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);

  // One-time temporary password banner
  const [tempCredBanner, setTempCredBanner] = useState<{
    username: string;
    password: string;
    label: string;
  } | null>(null);

  // Audit logs state
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsPage, setLogsPage] = useState(1);
  const [logsLoading, setLogsLoading] = useState(false);
  const PAGE_SIZE = 15;

  // Data Export/Import state
  const [exporting, setExporting] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  // 多选分卷备份时，除第 1 卷（数据卷）外的附件分卷，按文件名顺序依次导入
  const [importExtraFiles, setImportExtraFiles] = useState<File[]>([]);
  const [importMode, setImportMode] = useState<'merge' | 'overwrite' | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [newAdminUsername, setNewAdminUsername] = useState('');
  const [newAdminDisplayName, setNewAdminDisplayName] = useState('');
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [newAdminPasswordConfirm, setNewAdminPasswordConfirm] = useState('');
  const [importing, setImporting] = useState(false);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    setUsersLoading(true);
    try {
      const res = await adminApi.listUsers();
      setUsers(res.users);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载成员列表失败');
    } finally {
      setUsersLoading(false);
    }
  }, [isAdmin]);

  const loadLogs = useCallback(
    async (page: number) => {
      if (!isAdmin) return;
      setLogsLoading(true);
      try {
        const res = await adminApi.listAuditLogs({ page, pageSize: PAGE_SIZE });
        setLogs(res.items);
        setLogsTotal(res.total);
        setLogsPage(res.page);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : '加载审计日志失败');
      } finally {
        setLogsLoading(false);
      }
    },
    [isAdmin],
  );

  useEffect(() => {
    if (isAdmin && tab === 'users') {
      void loadUsers();
    }
  }, [isAdmin, tab, loadUsers]);

  useEffect(() => {
    if (isAdmin && tab === 'audit') {
      void loadLogs(logsPage);
    }
  }, [isAdmin, tab, logsPage, loadLogs]);

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await adminApi.createUser({
        username: newUsername.trim(),
        displayName: newDisplayName.trim(),
        role: newRole,
      });
      setUsers((prev) => [...prev, res.user]);
      setTempCredBanner({
        username: res.user.username,
        password: res.temporaryPassword,
        label: `成员「${res.user.displayName}」已创建`,
      });
      setNewUsername('');
      setNewDisplayName('');
      setNewRole('user');
      setShowCreate(false);
      burstSparkles(null, softGlow);
      onToast(`✦ 已创建成员 ${res.user.displayName}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '创建成员失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleStatus = async (u: AdminUserItem) => {
    setError(null);
    const nextStatus = u.status === 'active' ? 'disabled' : 'active';
    try {
      const res = await adminApi.updateUserStatus(u.id, nextStatus);
      setUsers((prev) => prev.map((item) => (item.id === u.id ? res.user : item)));
      onToast(
        nextStatus === 'disabled'
          ? `已停用 ${u.displayName} 并即时吊销其所有活跃会话`
          : `已重新启用 ${u.displayName}`,
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '更新状态失败');
    }
  };

  const handleConfirmDeleteUser = async () => {
    if (!deleteConfirmUser) return;
    const target = deleteConfirmUser;
    setError(null);
    setDeletingUserId(target.id);
    try {
      await adminApi.deleteUser(target.id);
      setUsers((prev) => prev.filter((item) => item.id !== target.id));
      setDeleteConfirmUser(null);
      onToast(`已永久删除成员「${target.displayName}」及其全部数据`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '删除成员失败');
    } finally {
      setDeletingUserId(null);
    }
  };

  const handleResetPassword = async (u: AdminUserItem, evt: MouseEvent) => {
    setError(null);
    try {
      const res = await adminApi.resetPassword(u.id);
      setTempCredBanner({
        username: u.username,
        password: res.temporaryPassword,
        label: `已为「${u.displayName}」重置临时密码`,
      });
      setUsers((prev) =>
        prev.map((item) => (item.id === u.id ? { ...item, mustChangePassword: true } : item)),
      );
      burstSparkles(evt, softGlow);
      onToast(`✦ 已重置 ${u.displayName} 的密码并踢下线`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '重置密码失败');
    }
  };

  const handleReset2fa = async (u: AdminUserItem) => {
    setError(null);
    try {
      const res = await adminApi.reset2fa(u.id);
      setUsers((prev) => prev.map((item) => (item.id === u.id ? res.user : item)));
      onToast(`已为 ${u.displayName} 解绑 2FA`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '解绑 2FA 失败');
    }
  };

  const copyTempCred = async (evt: MouseEvent) => {
    if (!tempCredBanner) return;
    try {
      await navigator.clipboard.writeText(
        `AirNote 账号：${tempCredBanner.username}\n临时密码：${tempCredBanner.password}`,
      );
      burstSparkles(evt, softGlow);
      onToast('✦ 已复制账号与临时密码');
    } catch {
      onToast('复制失败，请手动复制');
    }
  };

  const exportVolumes = async (totalVolumes: number, splitMb?: number) => {
    for (let index = 1; index <= totalVolumes; index += 1) {
      onToast(`正在导出第 ${index}/${totalVolumes} 卷...`);
      const { blob, filename } = await adminApi.exportData({ volume: index, splitMb });
      downloadBlob(filename, blob);
    }
    const body = `共 ${totalVolumes} 个分卷文件（part01 为数据卷，其余为附件卷），导入时请一次性全部选中`;
    onToast(`✦ 已分卷导出 ${totalVolumes} 个备份文件`);
    pushAppNotification({ title: '已分卷导出应用备份', body, category: 'backup', severity: 'success' });
  };

  const handleExportAllData = async (evt: MouseEvent, splitMb?: number) => {
    setError(null);
    setExporting(true);
    try {
      try {
        const { blob, filename } = await adminApi.exportData({ splitMb });
        downloadBlob(filename, blob);
        burstSparkles(evt, softGlow);
        onToast(`✦ 已导出应用专用备份「${filename}」`);
        pushAppNotification({
          title: '已导出应用专用备份',
          body: filename,
          category: 'backup',
          severity: 'success',
        });
      } catch (err) {
        const details = err instanceof ApiError ? (err.details as BackupVolumesRequiredDetails | undefined) : undefined;
        if (err instanceof ApiError && err.code === 'BACKUP_VOLUMES_REQUIRED' && details?.totalVolumes) {
          await exportVolumes(details.totalVolumes, splitMb);
          burstSparkles(evt, softGlow);
          return;
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof ApiError ? err.message : '导出数据失败';
      setError(message);
      pushAppNotification({
        title: '导出备份失败',
        body: message,
        category: 'backup',
        severity: 'critical',
        dedupeKey: 'backup:export',
      });
    } finally {
      setExporting(false);
    }
  };

  const handleSelectImportFile = (e: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const files = Array.from(e.target.files ?? []).sort((a, b) => a.name.localeCompare(b.name));
    setImportFile(files[0] ?? null);
    setImportExtraFiles(files.slice(1));
    setImportMode(null);
    setTotpCode('');
    setUseRecoveryCode(false);
    setNewAdminUsername('');
    setNewAdminDisplayName('');
    setNewAdminPassword('');
    setNewAdminPasswordConfirm('');
  };

  const handleExecuteImport = async (e: FormEvent) => {
    e.preventDefault();
    if (!importFile || !importMode) return;
    setError(null);

    if (importMode === 'overwrite') {
      if (!currentUser.totpEnabled) {
        setError('覆盖导入属于高危初始化操作，请先开启双因素认证 (2FA)');
        return;
      }
      if (newAdminPassword !== newAdminPasswordConfirm) {
        setError('两次输入的新管理员密码不一致');
        return;
      }
    }

    setImporting(true);
    try {
      const res = await adminApi.importData({
        file: importFile,
        mode: importMode,
        ...(importMode === 'overwrite'
          ? {
              totpCode: totpCode.trim(),
              isRecoveryCode: useRecoveryCode,
              newAdminUsername: newAdminUsername.trim(),
              newAdminDisplayName: newAdminDisplayName.trim(),
              newAdminPassword,
            }
          : {}),
      });

      if (res.requiresRelogin) {
        const pending = importExtraFiles.length;
        const msg = `系统已重新初始化并导入数据（${res.stats.users} 位成员，${res.stats.pages} 篇页面），请使用新管理员账号登录${
          pending > 0 ? `；登录后请在「导入/导出」中继续导入剩余 ${pending} 个附件分卷（合并模式）` : ''
        }`;
        pushAppNotification({
          title: '覆盖导入完成',
          body: msg,
          category: 'backup',
          severity: 'success',
        });
        onRequireRelogin(`✦ ${msg}`);
        return;
      }

      let attachmentsRestored = res.mode === 'attachments' ? res.stats.attachments : 0;
      for (let i = 0; i < importExtraFiles.length; i += 1) {
        onToast(`正在导入附件分卷 ${i + 1}/${importExtraFiles.length}...`);
        const part = await adminApi.importData({ file: importExtraFiles[i], mode: 'merge' });
        attachmentsRestored += part.stats.attachments;
      }

      await onDataImported();
      setImportFile(null);
      setImportExtraFiles([]);
      setImportMode(null);
      const summary =
        res.mode === 'attachments'
          ? `已补写 ${attachmentsRestored} 个附件`
          : `新增 ${res.stats.users} 位成员、${res.stats.notebooks} 本笔记本、${res.stats.pages} 篇页面${
              attachmentsRestored > 0 ? `，补写 ${attachmentsRestored} 个分卷附件` : ''
            }`;
      onToast(`✦ 合并导入完成：${summary}`);
      pushAppNotification({
        title: '合并导入完成',
        body: summary,
        category: 'backup',
        severity: 'success',
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : '导入数据失败，请检查文件或验证信息';
      setError(message);
      pushAppNotification({
        title: '导入备份失败',
        body: message,
        category: 'backup',
        severity: 'critical',
        dedupeKey: 'backup:import',
      });
    } finally {
      setImporting(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(logsTotal / PAGE_SIZE));

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(10, 15, 35, 0.45)', backdropFilter: 'blur(8px)' }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="crystal-card w-full max-w-2xl max-h-[88dvh] flex flex-col rounded-3xl overflow-hidden animate-crystal"
      >
        {/* Header */}
        <div
          className="px-6 py-4 flex items-center justify-between gap-3 shrink-0"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <div className="min-w-0">
            <h3 className="text-base font-extrabold truncate">设置</h3>
            <p className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
              {isAdmin
                ? '外观设置 · 密码与 2FA · 用户管理 · 安全审计日志 · 导入/导出'
                : '外观设置 · 修改密码与 2FA 安全设置'}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isAdmin && tab === 'users' && (
              <button
                type="button"
                onClick={() => {
                  setShowCreate((prev) => !prev);
                  setError(null);
                }}
                className="btn-crystal px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer"
              >
                {showCreate ? '收起表单' : '+ 创建成员'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer"
              style={{ background: 'var(--glass-subtle)', color: 'var(--text-secondary)' }}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Tab Bar */}
        <div
          className="px-6 py-2.5 flex flex-wrap items-center gap-1.5 shrink-0"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <button
            type="button"
            onClick={() => {
              setTab('appearance');
              setError(null);
            }}
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
            style={{
              background: tab === 'appearance' ? 'var(--brand-soft)' : 'transparent',
              color: tab === 'appearance' ? 'var(--brand)' : 'var(--text-secondary)',
            }}
          >
            外观设置
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('security');
              setError(null);
            }}
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
            style={{
              background: tab === 'security' ? 'var(--brand-soft)' : 'transparent',
              color: tab === 'security' ? 'var(--brand)' : 'var(--text-secondary)',
            }}
          >
            密码与 2FA
          </button>
          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => {
                  setTab('users');
                  setError(null);
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
                style={{
                  background: tab === 'users' ? 'var(--brand-soft)' : 'transparent',
                  color: tab === 'users' ? 'var(--brand)' : 'var(--text-secondary)',
                }}
              >
                用户管理{users.length > 0 ? ` (${users.length})` : ''}
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('audit');
                  setLogsPage(1);
                  setError(null);
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
                style={{
                  background: tab === 'audit' ? 'var(--brand-soft)' : 'transparent',
                  color: tab === 'audit' ? 'var(--brand)' : 'var(--text-secondary)',
                }}
              >
                安全审计日志
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('data');
                  setError(null);
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
                style={{
                  background: tab === 'data' ? 'var(--brand-soft)' : 'transparent',
                  color: tab === 'data' ? 'var(--brand)' : 'var(--text-secondary)',
                }}
              >
                导入/导出
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setTab('about');
              setError(null);
            }}
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors"
            style={{
              background: tab === 'about' ? 'var(--brand-soft)' : 'transparent',
              color: tab === 'about' ? 'var(--brand)' : 'var(--text-secondary)',
            }}
          >
            关于
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {error && (
            <div
              className="px-3.5 py-2.5 rounded-2xl text-xs font-medium"
              style={{
                background: 'rgba(244, 63, 94, 0.12)',
                border: '1px solid rgba(244, 63, 94, 0.30)',
                color: '#f43f5e',
              }}
            >
              {error}
            </div>
          )}

          {/* ==================== Tab 1: 外观设置 ==================== */}
          {tab === 'appearance' && (
            <div className="space-y-4">
              {/* Theme Switch */}
              <div
                className="p-4 rounded-2xl space-y-3"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div>
                  <div className="text-sm font-bold">深浅外观</div>
                  <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    在清爽明亮的「冰晶晨露」与静谧深邃的「星钻夜幕」之间自由切换，或自动跟随系统外观
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <button
                    type="button"
                    onClick={(e) => onSetTheme('light', e)}
                    className="p-3.5 rounded-2xl text-left cursor-pointer transition-all"
                    style={{
                      background: theme === 'light' ? 'var(--brand-soft)' : 'var(--glass-input)',
                      border: `1.5px solid ${theme === 'light' ? 'var(--brand)' : 'var(--border-soft)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-base">💎</span>
                      {theme === 'light' && (
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--brand)', color: '#fff' }}
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-extrabold">冰晶晨露（浅色）</div>
                    <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      通透明亮，适合白天阅读与整理
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => onSetTheme('dark', e)}
                    className="p-3.5 rounded-2xl text-left cursor-pointer transition-all"
                    style={{
                      background: theme === 'dark' ? 'var(--brand-soft)' : 'var(--glass-input)',
                      border: `1.5px solid ${theme === 'dark' ? 'var(--brand)' : 'var(--border-soft)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-base">🌙</span>
                      {theme === 'dark' && (
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--brand)', color: '#fff' }}
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-extrabold">星钻夜幕（深色）</div>
                    <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      深邃低眩光，适合夜间沉浸书写
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => onSetTheme('auto', e)}
                    className="p-3.5 rounded-2xl text-left cursor-pointer transition-all"
                    style={{
                      background: theme === 'auto' ? 'var(--brand-soft)' : 'var(--glass-input)',
                      border: `1.5px solid ${theme === 'auto' ? 'var(--brand)' : 'var(--border-soft)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-base">🌗</span>
                      {theme === 'auto' && (
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--brand)', color: '#fff' }}
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-extrabold">跟随系统（自动）</div>
                    <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      自动跟随设备外观（当前：{resolvedTheme === 'dark' ? '深色' : '浅色'}）
                    </div>
                  </button>
                </div>
              </div>

              {/* Glow Intensity */}
              <div
                className="p-4 rounded-2xl space-y-3"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div>
                  <div className="text-sm font-bold">光效强度</div>
                  <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    控制极光背景、琉璃折光边框、光标镜面高光与星光粒子的呈现强度
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={(e) => onSetSoftGlow(false, e)}
                    className="p-3.5 rounded-2xl text-left cursor-pointer transition-all"
                    style={{
                      background: !softGlow ? 'var(--brand-soft)' : 'var(--glass-input)',
                      border: `1.5px solid ${!softGlow ? 'var(--brand)' : 'var(--border-soft)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-base">✦</span>
                      {!softGlow && (
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--brand)', color: '#fff' }}
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-extrabold">璀璨琉璃（强光效）</div>
                    <div className="text-[11px] mt-0.5 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      饱满流光极光、高饱和折光边框、光标高光追踪与星尘粒子
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => onSetSoftGlow(true, e)}
                    className="p-3.5 rounded-2xl text-left cursor-pointer transition-all"
                    style={{
                      background: softGlow ? 'var(--brand-soft)' : 'var(--glass-input)',
                      border: `1.5px solid ${softGlow ? 'var(--brand)' : 'var(--border-soft)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-base">🫧</span>
                      {softGlow && (
                        <span
                          className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                          style={{ background: 'var(--brand)', color: '#fff' }}
                        >
                          当前
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-extrabold">柔和护眼（极简光效）</div>
                    <div className="text-[11px] mt-0.5 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      大幅淡化极光背景、关闭粒子与光标高光，纯净磨砂更专注
                    </div>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ==================== Tab 2: 密码与 2FA (All Users) ==================== */}
          {tab === 'security' && (
            <SecuritySettingsPanel
              user={currentUser}
              softGlow={softGlow}
              onUserUpdated={onUserUpdated}
              onToast={onToast}
            />
          )}

          {/* ==================== Tab 3: 用户管理 (Admin Only) ==================== */}
          {isAdmin && tab === 'users' && (
            <>
              {tempCredBanner && (
                <div
                  className="p-4 rounded-2xl space-y-2 animate-crystal"
                  style={{
                    background: 'rgba(16, 185, 129, 0.10)',
                    border: '1px solid rgba(16, 185, 129, 0.30)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-emerald-500">
                      ✦ {tempCredBanner.label}（临时密码仅显示一次）
                    </span>
                    <button
                      type="button"
                      onClick={() => setTempCredBanner(null)}
                      className="text-xs cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono-num text-xs space-y-0.5">
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>账号：</span>
                        <strong>{tempCredBanner.username}</strong>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>临时密码：</span>
                        <strong className="select-all">{tempCredBanner.password}</strong>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={copyTempCred}
                      className="px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer"
                      style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
                    >
                      一键复制分发
                    </button>
                  </div>
                </div>
              )}

              {deleteConfirmUser && (
                <div
                  className="p-4 rounded-2xl space-y-3 animate-crystal"
                  style={{
                    background: 'rgba(244, 63, 94, 0.10)',
                    border: '1.5px solid rgba(244, 63, 94, 0.45)',
                  }}
                >
                  <div className="flex items-start gap-2.5">
                    <span className="text-base leading-none mt-0.5">⚠️</span>
                    <div className="space-y-1">
                      <div className="text-xs font-extrabold text-rose-500">
                        危险操作：确认永久删除成员「{deleteConfirmUser.displayName} ({deleteConfirmUser.username})」？
                      </div>
                      <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                        删除后将<strong>立即且永久清除该用户账号及其所有数据</strong>（包括其全部笔记本、分区、页面、私有附件与活跃登录会话），操作<strong>不可撤销</strong>。
                      </div>
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={deletingUserId !== null}
                      onClick={() => setDeleteConfirmUser(null)}
                      className="px-3.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer"
                      style={{ background: 'var(--glass-input)', color: 'var(--text-secondary)' }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={deletingUserId !== null}
                      onClick={() => void handleConfirmDeleteUser()}
                      className="px-4 py-1.5 rounded-xl text-xs font-bold text-white cursor-pointer disabled:opacity-60"
                      style={{ background: '#e11d48' }}
                    >
                      {deletingUserId ? '正在删除...' : '确认永久删除'}
                    </button>
                  </div>
                </div>
              )}

              {showCreate && (
                <form
                  onSubmit={handleCreateUser}
                  className="p-4 rounded-2xl space-y-3 animate-crystal"
                  style={{
                    background: 'var(--callout-bg)',
                    border: '1px solid var(--callout-border)',
                  }}
                >
                  <div className="text-xs font-bold">创建新受邀成员（系统自动生成一次性强密码）</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <input
                      type="text"
                      required
                      value={newDisplayName}
                      onChange={(e) => setNewDisplayName(e.target.value)}
                      placeholder="成员姓名（如：陈默）"
                      className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <input
                      type="text"
                      required
                      value={newUsername}
                      onChange={(e) => setNewUsername(e.target.value)}
                      placeholder="登录账号 / 邮箱"
                      className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <select
                      value={newRole}
                      onChange={(e) => setNewRole(e.target.value as UserRole)}
                      className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <option value="user">普通成员</option>
                      <option value="admin">管理员</option>
                    </select>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCreate(false)}
                      className="px-3.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer"
                      style={{ background: 'var(--glass-subtle)', color: 'var(--text-secondary)' }}
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="btn-crystal px-4 py-1.5 rounded-xl text-xs font-bold cursor-pointer"
                    >
                      {submitting ? '创建中...' : '确认创建并生成密码'}
                    </button>
                  </div>
                </form>
              )}

              {usersLoading ? (
                <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  正在加载成员列表...
                </div>
              ) : (
                <div className="space-y-2.5">
                  {users.map((u) => {
                    const isSelf = u.id === currentUser.id;
                    return (
                      <div
                        key={u.id}
                        className="p-3.5 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        style={{
                          background: 'var(--glass-subtle)',
                          border: '1px solid var(--border-soft)',
                        }}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-9 h-9 rounded-xl btn-crystal flex items-center justify-center text-xs font-bold shrink-0">
                            {u.displayName.slice(0, 1)}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-bold truncate">{u.displayName}</span>
                              {u.role === 'admin' && (
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                                  style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
                                >
                                  管理员
                                </span>
                              )}
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                                style={{
                                  background: u.totpEnabled
                                    ? 'rgba(16, 185, 129, 0.14)'
                                    : 'var(--glass-hover)',
                                  color: u.totpEnabled ? '#10b981' : 'var(--text-muted)',
                                }}
                              >
                                {u.totpEnabled ? '2FA 已开启' : '未开 2FA'}
                              </span>
                              {u.status === 'disabled' && (
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-500"
                                  style={{ background: 'rgba(244, 63, 94, 0.12)' }}
                                >
                                  已停用
                                </span>
                              )}
                            </div>
                            <div
                              className="text-[11px] font-mono-num truncate mt-0.5"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {u.username} · 最近登录：{formatTime(u.lastLoginAt)}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => handleResetPassword(u, e)}
                            className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold cursor-pointer"
                            style={{
                              background: 'var(--glass-input)',
                              border: '1px solid var(--border-soft)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            重置密码
                          </button>
                          {u.totpEnabled && (
                            <button
                              type="button"
                              onClick={() => handleReset2fa(u)}
                              className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold cursor-pointer"
                              style={{ background: 'rgba(245, 158, 11, 0.12)', color: '#d97706' }}
                            >
                              解绑 2FA
                            </button>
                          )}
                          {!isSelf && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleToggleStatus(u)}
                                className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold cursor-pointer"
                                style={{
                                  background:
                                    u.status === 'active'
                                      ? 'rgba(245, 158, 11, 0.12)'
                                      : 'rgba(16, 185, 129, 0.12)',
                                  color: u.status === 'active' ? '#d97706' : '#10b981',
                                }}
                              >
                                {u.status === 'active' ? '停用' : '启用'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setError(null);
                                  setDeleteConfirmUser(u);
                                }}
                                className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold cursor-pointer"
                                style={{
                                  background: 'rgba(244, 63, 94, 0.12)',
                                  color: '#f43f5e',
                                }}
                              >
                                删除
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* ==================== Tab 3: 安全审计日志 (Admin Only) ==================== */}
          {isAdmin && tab === 'audit' && (
            <>
              {logsLoading ? (
                <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  正在加载审计日志...
                </div>
              ) : logs.length === 0 ? (
                <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  暂无安全审计记录
                </div>
              ) : (
                <div className="space-y-2">
                  {logs.map((item) => (
                    <div
                      key={item.id}
                      className="p-3 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs"
                      style={{
                        background: 'var(--glass-subtle)',
                        border: '1px solid var(--border-soft)',
                      }}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold" style={{ color: 'var(--text-primary)' }}>
                            {ACTION_LABELS[item.action] || item.action}
                          </span>
                          <span
                            className="font-mono-num text-[10px] px-1.5 py-0.5 rounded"
                            style={{ background: 'var(--glass-input)', color: 'var(--text-muted)' }}
                          >
                            {item.action}
                          </span>
                        </div>
                        <div
                          className="text-[11px] mt-0.5 truncate"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          操作者：
                          {item.actorDisplayName
                            ? `${item.actorDisplayName} (${item.actorUsername})`
                            : '系统 / 未登录'}
                          {item.targetInfo ? ` · ${item.targetInfo}` : ''}
                        </div>
                      </div>
                      <div
                        className="font-mono-num text-[11px] shrink-0 sm:text-right"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <div>{formatTime(item.createdAt)}</div>
                        <div>IP: {item.ipAddress || '-'}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {logsTotal > PAGE_SIZE && (
                <div className="flex items-center justify-between pt-2 text-xs">
                  <span style={{ color: 'var(--text-muted)' }}>
                    共 {logsTotal} 条 · 第 {logsPage} / {totalPages} 页
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={logsPage <= 1}
                      onClick={() => setLogsPage((p) => Math.max(1, p - 1))}
                      className="px-3 py-1 rounded-xl font-semibold cursor-pointer disabled:opacity-40"
                      style={{ background: 'var(--glass-subtle)' }}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      disabled={logsPage >= totalPages}
                      onClick={() => setLogsPage((p) => Math.min(totalPages, p + 1))}
                      className="px-3 py-1 rounded-xl font-semibold cursor-pointer disabled:opacity-40"
                      style={{ background: 'var(--glass-subtle)' }}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* ==================== Tab 4: 导入/导出 (Admin Only) ==================== */}
          {isAdmin && tab === 'data' && (
            <div className="space-y-4">
              {/* Export Card */}
              <div
                className="p-4 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div className="space-y-1">
                  <div className="text-sm font-bold">导出全部应用数据</div>
                  <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    打包导出全量成员、笔记本、分区、页面、附件与审计日志，生成 AirNote 专属加密格式（<code className="font-mono-num">.airnote</code>），仅限本应用识别与恢复。
                  </div>
                </div>
                <button
                  type="button"
                  disabled={exporting}
                  onClick={(e) => void handleExportAllData(e)}
                  className="btn-crystal px-4 py-2 rounded-xl text-xs font-bold cursor-pointer shrink-0"
                >
                  {exporting ? '正在打包导出...' : '↓ 导出全部数据'}
                </button>
                <button
                  type="button"
                  disabled={exporting}
                  onClick={(e) => void handleExportAllData(e, 30)}
                  title="按每卷附件约 30 MB 分卷导出，用于迁移到 Cloudflare 免费版实例"
                  className="px-3 py-2 rounded-xl text-[11px] font-semibold cursor-pointer shrink-0"
                  style={{ background: 'var(--glass-input)', border: '1px solid var(--border-soft)' }}
                >
                  分卷导出
                </button>
              </div>

              {/* Import Card */}
              <div
                className="p-4 rounded-2xl space-y-3.5"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div className="space-y-1">
                  <div className="text-sm font-bold">导入应用数据</div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    请选择由 AirNote 导出的专用备份文件（<code className="font-mono-num">.airnote</code>）。
                  </div>
                </div>

                <div>
                  <label
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer"
                    style={{
                      background: 'var(--glass-input)',
                      border: '1px dashed var(--border-strong)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <span>📁 选择 .airnote 备份文件</span>
                    <input
                      type="file"
                      accept=".airnote,application/octet-stream"
                      multiple
                      className="hidden"
                      onChange={handleSelectImportFile}
                    />
                  </label>
                  {importFile && (
                    <span
                      className="ml-3 text-xs font-mono-num"
                      style={{ color: 'var(--brand)' }}
                    >
                      已选择：{importFile.name} ({(importFile.size / 1024).toFixed(1)} KB)
                      {importExtraFiles.length > 0 && `，另含 ${importExtraFiles.length} 个附件分卷`}
                    </span>
                  )}
                </div>

                {importFile && (
                  <div className="space-y-3 pt-2" style={{ borderTop: '1px solid var(--border-soft)' }}>
                    <div className="text-xs font-bold">是否覆盖当前数据？</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setImportMode('merge');
                          setError(null);
                        }}
                        className="p-3 rounded-2xl text-left cursor-pointer transition-all"
                        style={{
                          background:
                            importMode === 'merge' ? 'var(--brand-soft)' : 'var(--glass-input)',
                          border: `1.5px solid ${importMode === 'merge' ? 'var(--brand)' : 'var(--border-soft)'}`,
                        }}
                      >
                        <div className="text-xs font-extrabold">不覆盖 · 合并导入</div>
                        <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                          保留当前所有数据，仅补充导入备份中尚未存在的记录与附件
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setImportMode('overwrite');
                          setError(null);
                        }}
                        className="p-3 rounded-2xl text-left cursor-pointer transition-all"
                        style={{
                          background:
                            importMode === 'overwrite'
                              ? 'rgba(244, 63, 94, 0.12)'
                              : 'var(--glass-input)',
                          border: `1.5px solid ${importMode === 'overwrite' ? '#f43f5e' : 'var(--border-soft)'}`,
                        }}
                      >
                        <div className="text-xs font-extrabold text-rose-500">
                          覆盖当前数据（危险操作）
                        </div>
                        <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                          相当于重新初始化系统，需 2FA 安全确认并设置新管理员信息
                        </div>
                      </button>
                    </div>

                    {importMode === 'merge' && (
                      <form onSubmit={handleExecuteImport} className="flex justify-end pt-1">
                        <button
                          type="submit"
                          disabled={importing}
                          className="btn-crystal px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
                        >
                          {importing ? '正在合并导入...' : '开始合并导入'}
                        </button>
                      </form>
                    )}

                    {importMode === 'overwrite' && (
                      <form
                        onSubmit={handleExecuteImport}
                        className="p-4 rounded-2xl space-y-3.5 animate-crystal"
                        style={{
                          background: 'rgba(244, 63, 94, 0.08)',
                          border: '1px solid rgba(244, 63, 94, 0.35)',
                        }}
                      >
                        <div className="text-xs font-extrabold text-rose-500">
                          ⚠️ 危险操作警告：覆盖导入将清空当前系统所有数据、附件与登录会话，相当于重新初始化系统！
                        </div>

                        {!currentUser.totpEnabled ? (
                          <div
                            className="p-3 rounded-xl space-y-2"
                            style={{ background: 'var(--glass-elevated)' }}
                          >
                            <div className="text-xs font-bold text-amber-500">
                              您的管理员账号尚未开启双因素认证 (2FA)
                            </div>
                            <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              为防止误操作或越权清空数据，执行覆盖导入前必须先开启 2FA 并完成动态验证码校验。
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setTab('security');
                                setError(null);
                              }}
                              className="px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer"
                              style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
                            >
                              前往开启 2FA →
                            </button>
                          </div>
                        ) : (
                          <>
                            {/* Step 1: 2FA Verification */}
                            <div className="space-y-2">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold">
                                  1. 管理员 2FA 安全确认
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setUseRecoveryCode((v) => !v);
                                    setTotpCode('');
                                  }}
                                  className="text-[11px] font-semibold cursor-pointer"
                                  style={{ color: 'var(--brand)' }}
                                >
                                  {useRecoveryCode ? '改用 6 位动态验证码' : '使用备用恢复码'}
                                </button>
                              </div>
                              <input
                                type="text"
                                required
                                inputMode={useRecoveryCode ? 'text' : 'numeric'}
                                value={totpCode}
                                onChange={(e) => setTotpCode(e.target.value)}
                                placeholder={
                                  useRecoveryCode
                                    ? '输入 8 位备用恢复码（如 ABCD-EFGH）'
                                    : '输入当前管理员 6 位动态验证码'
                                }
                                className="w-full px-3.5 py-2 rounded-xl text-[16px] sm:text-xs font-mono-num outline-none"
                                style={{
                                  background: 'var(--glass-input)',
                                  border: '1px solid var(--border-strong)',
                                  color: 'var(--text-primary)',
                                }}
                              />
                            </div>

                            {/* Step 2: New Admin Info */}
                            <div className="space-y-2">
                              <div className="text-xs font-bold">
                                2. 填写初始化后的新管理员信息
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                <input
                                  type="text"
                                  required
                                  value={newAdminUsername}
                                  onChange={(e) => setNewAdminUsername(e.target.value)}
                                  placeholder="新管理员登录账号"
                                  className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                                  style={{
                                    background: 'var(--glass-input)',
                                    border: '1px solid var(--border-strong)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                                <input
                                  type="text"
                                  required
                                  value={newAdminDisplayName}
                                  onChange={(e) => setNewAdminDisplayName(e.target.value)}
                                  placeholder="新管理员显示姓名"
                                  className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                                  style={{
                                    background: 'var(--glass-input)',
                                    border: '1px solid var(--border-strong)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                                <input
                                  type="password"
                                  required
                                  minLength={8}
                                  value={newAdminPassword}
                                  onChange={(e) => setNewAdminPassword(e.target.value)}
                                  placeholder="新管理员密码（至少 8 位）"
                                  className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                                  style={{
                                    background: 'var(--glass-input)',
                                    border: '1px solid var(--border-strong)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                                <input
                                  type="password"
                                  required
                                  minLength={8}
                                  value={newAdminPasswordConfirm}
                                  onChange={(e) => setNewAdminPasswordConfirm(e.target.value)}
                                  placeholder="再次确认新管理员密码"
                                  className="px-3.5 py-2 rounded-xl text-[16px] sm:text-xs outline-none"
                                  style={{
                                    background: 'var(--glass-input)',
                                    border: '1px solid var(--border-strong)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                              </div>
                            </div>

                            <div className="flex justify-end gap-2 pt-1">
                              <button
                                type="button"
                                disabled={importing}
                                onClick={() => setImportMode(null)}
                                className="px-3.5 py-2 rounded-xl text-xs font-semibold cursor-pointer"
                                style={{
                                  background: 'var(--glass-input)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                取消
                              </button>
                              <button
                                type="submit"
                                disabled={importing}
                                className="px-4 py-2 rounded-xl text-xs font-bold text-white cursor-pointer disabled:opacity-60"
                                style={{ background: '#e11d48' }}
                              >
                                {importing ? '正在初始化并导入...' : '确认初始化并覆盖导入'}
                              </button>
                            </div>
                          </>
                        )}
                      </form>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ==================== Tab: 关于 (All Users) ==================== */}
          {tab === 'about' && (
            <div className="py-4 flex flex-col items-center text-center space-y-4 animate-crystal">
              <BrandLogo size="lg" />
              <div className="space-y-1">
                <h4 className="text-lg font-extrabold tracking-tight">AirNote</h4>
                <div
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold font-mono-num"
                  style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
                >
                  Version {__APP_VERSION__}
                </div>
              </div>
              <p
                className="text-xs leading-relaxed max-w-md"
                style={{ color: 'var(--text-secondary)' }}
              >
                轻盈、私密、私有化部署的个人与受邀小团队网络记事本。采用笔记本 → 分区 → 页面 / 子页面三级结构，支持双因素认证 (2FA)、用户数据严格隔离与全文实时检索。
              </p>
              <div
                className="w-full max-w-md p-4 rounded-2xl grid grid-cols-2 gap-3 text-left text-xs"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    当前版本
                  </div>
                  <div className="font-mono-num font-bold mt-0.5">v{__APP_VERSION__}</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    数据存储
                  </div>
                  <div className="font-bold mt-0.5">私有化 SQLite + FTS5</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    安全隔离
                  </div>
                  <div className="font-bold mt-0.5">独立账号隔离 · TOTP 2FA</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    备份格式
                  </div>
                  <div className="font-mono-num font-bold mt-0.5">.airnote / Markdown</div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
