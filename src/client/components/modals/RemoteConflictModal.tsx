import { useState } from 'react';
import { AlertTriangle, Copy, RefreshCw, ShieldAlert } from 'lucide-react';
import type { PageDetail } from '@shared/types';
import { type RemoteConflictState, formatRelativeTime } from '@client/stores/useWorkspace';
import { copyTextToClipboard } from '@client/utils/markdown';

interface RemoteConflictModalProps {
  conflict: RemoteConflictState;
  localPage: PageDetail | null;
  onLoadRemote: () => Promise<void>;
  onKeepLocal: () => Promise<void>;
  onToast: (message: string) => void;
}

export function RemoteConflictModal({
  conflict,
  localPage,
  onLoadRemote,
  onKeepLocal,
  onToast,
}: RemoteConflictModalProps) {
  const [busy, setBusy] = useState<'remote' | 'local' | null>(null);

  const isDeleted = conflict.kind === 'deleted';
  const serverPage = conflict.serverPage;

  const handleCopyLocal = async () => {
    if (!localPage) return;
    const text = [localPage.title, localPage.contentText].filter(Boolean).join('\n\n');
    const ok = await copyTextToClipboard(text || '');
    onToast(ok ? '✦ 已复制当前页面本地内容到剪贴板' : '复制失败，请手动复制');
  };

  const handleLoadRemote = async () => {
    setBusy('remote');
    try {
      await onLoadRemote();
    } finally {
      setBusy(null);
    }
  };

  const handleKeepLocal = async () => {
    setBusy('local');
    try {
      await onKeepLocal();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(10, 15, 35, 0.52)', backdropFilter: 'blur(8px)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="remote-conflict-title"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="crystal-card w-full max-w-lg rounded-3xl p-6 space-y-4 animate-crystal"
      >
        <div className="flex items-start gap-3">
          <div
            className="w-10 h-10 rounded-2xl flex items-center justify-center shrink-0"
            style={{
              background: isDeleted
                ? 'rgba(244, 63, 94, 0.12)'
                : conflict.hasLocalChanges
                  ? 'rgba(245, 158, 11, 0.14)'
                  : 'var(--brand-soft)',
              color: isDeleted
                ? '#F43F5E'
                : conflict.hasLocalChanges
                  ? '#F59E0B'
                  : 'var(--brand)',
            }}
          >
            {isDeleted ? (
              <ShieldAlert className="w-5 h-5" />
            ) : conflict.hasLocalChanges ? (
              <AlertTriangle className="w-5 h-5" />
            ) : (
              <RefreshCw className="w-5 h-5" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h3 id="remote-conflict-title" className="text-base font-extrabold">
              {isDeleted
                ? '当前页面已在其他设备被删除'
                : conflict.hasLocalChanges
                  ? '检测到多端编辑冲突'
                  : '其他设备已更新当前页面'}
            </h3>
            <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {isDeleted
                ? conflict.permanent
                  ? '另一台设备已彻底删除此页面。由于您当前正在编辑或停留于输入框中，已暂缓自动关闭。'
                  : '另一台设备已将此页面移至回收站。由于您当前正在编辑或停留于输入框中，已暂缓自动切换。'
                : conflict.hasLocalChanges
                  ? '另一台设备保存了新内容，同时您在本设备也有未同步的本地修改。为防止内容丢失，请选择要保留的版本：'
                  : '另一台设备刚刚更新了此页面。由于当前光标仍在编辑区域，已保守暂停自动刷新，是否立即加载最新内容？'}
            </p>
          </div>
        </div>

        {/* Version Comparison Preview */}
        {!isDeleted && serverPage && (
          <div className="space-y-2.5">
            <div
              className="rounded-2xl p-3.5 space-y-1"
              style={{
                background: 'var(--brand-soft)',
                border: '1px solid var(--border-strong)',
              }}
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-bold">
                <span style={{ color: 'var(--brand)' }}>✦ 云端最新版本</span>
                <span className="font-mono-num" style={{ color: 'var(--text-muted)' }}>
                  更新于 {formatRelativeTime(serverPage.updatedAt)}
                </span>
              </div>
              <div className="text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                {serverPage.title || '无标题页面'}
              </div>
              <div className="text-[11px] line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                {serverPage.preview || '（空白正文）'}
              </div>
            </div>

            {conflict.hasLocalChanges && localPage && (
              <div
                className="rounded-2xl p-3.5 space-y-1"
                style={{
                  background: 'var(--glass-subtle)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-bold">
                  <span style={{ color: 'var(--text-secondary)' }}>当前设备本地草稿</span>
                  <span className="font-mono-num" style={{ color: 'var(--text-muted)' }}>
                    未同步修改
                  </span>
                </div>
                <div className="text-xs font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                  {localPage.title || '无标题页面'}
                </div>
                <div className="text-[11px] line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                  {localPage.preview || '（空白正文）'}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2 pt-1">
          {localPage && (conflict.hasLocalChanges || isDeleted) ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleCopyLocal()}
              className="px-3.5 py-2.5 rounded-2xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
              style={{
                background: 'var(--glass-subtle)',
                border: '1px solid var(--border-soft)',
                color: 'var(--text-secondary)',
              }}
            >
              <Copy className="w-3.5 h-3.5" />
              复制本地内容
            </button>
          ) : (
            <div />
          )}

          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleKeepLocal()}
              className="px-4 py-2.5 rounded-2xl text-xs font-bold cursor-pointer disabled:opacity-50"
              style={
                !isDeleted && conflict.hasLocalChanges
                  ? {
                      background: 'rgba(245, 158, 11, 0.12)',
                      color: '#D97706',
                      border: '1px solid rgba(245, 158, 11, 0.28)',
                    }
                  : {
                      background: 'var(--glass-subtle)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border-soft)',
                    }
              }
            >
              {busy === 'local'
                ? '正在保存...'
                : isDeleted
                  ? '暂留此页'
                  : conflict.hasLocalChanges
                    ? '保留本地并覆盖云端'
                    : '暂不更新'}
            </button>

            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleLoadRemote()}
              className="btn-crystal px-4 py-2.5 rounded-2xl text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {busy === 'remote'
                ? '正在加载...'
                : isDeleted
                  ? '关闭此页面'
                  : '加载最新版本'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
