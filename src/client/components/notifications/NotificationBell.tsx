import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AppNotificationItem,
  type NotificationCategory,
  clearAllNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationsRead,
  runNotificationAction,
  useNotifications,
} from '@client/stores/notifications';
import { formatRelativeTime } from '@client/stores/useWorkspace';

interface NotificationBellProps {
  variant?: 'desktop' | 'mobile';
}

const CATEGORY_META: Record<NotificationCategory, { label: string; icon: string }> = {
  system: { label: '系统', icon: '⚡' },
  download: { label: '下载', icon: '⬇' },
  sync: { label: '同步', icon: '☁' },
  attachment: { label: '附件', icon: '📎' },
  backup: { label: '备份', icon: '🛡' },
};

export function NotificationBell({ variant = 'desktop' }: NotificationBellProps) {
  const { items, unreadCount } = useNotifications();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewedUnreadIdsRef = useRef<string[]>([]);

  const closeAndAcknowledge = useCallback(() => {
    setOpen(false);
    if (viewedUnreadIdsRef.current.length > 0) {
      const ids = viewedUnreadIdsRef.current;
      viewedUnreadIdsRef.current = [];
      markNotificationsRead(ids);
    }
  }, []);

  const handleToggle = () => {
    if (open) {
      closeAndAcknowledge();
    } else {
      viewedUnreadIdsRef.current = items.filter((item) => !item.read).map((item) => item.id);
      setOpen(true);
    }
  };

  // Track any new unread notifications that arrive while the popover is already open
  useEffect(() => {
    if (!open) return;
    const currentSet = new Set(viewedUnreadIdsRef.current);
    for (const item of items) {
      if (!item.read && !currentSet.has(item.id)) {
        viewedUnreadIdsRef.current.push(item.id);
      }
    }
  }, [open, items]);

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeAndAcknowledge();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAndAcknowledge();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, closeAndAcknowledge]);

  const handleItemClick = (item: AppNotificationItem) => {
    if (!item.read) {
      markNotificationRead(item.id);
    }
  };

  const buttonClass =
    variant === 'mobile'
      ? 'relative w-10 h-10 rounded-2xl flex items-center justify-center cursor-pointer transition-colors'
      : 'relative w-8 h-8 rounded-xl flex items-center justify-center cursor-pointer transition-colors';

  const buttonStyle =
    variant === 'mobile'
      ? {
          background: open ? 'var(--brand-soft)' : 'var(--glass-elevated)',
          border: '1px solid var(--rim-outer)',
          color: open || unreadCount > 0 ? 'var(--brand)' : 'var(--text-secondary)',
        }
      : {
          background: open ? 'var(--brand-soft)' : 'var(--glass-subtle)',
          border: '1px solid var(--border-soft)',
          color: open || unreadCount > 0 ? 'var(--brand)' : 'var(--text-secondary)',
        };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={handleToggle}
        className={buttonClass}
        style={buttonStyle}
        title={unreadCount > 0 ? `通知中心（${unreadCount} 条关键未读）` : '通知中心'}
        aria-label="通知中心"
        aria-expanded={open}
      >
        <svg
          width={variant === 'mobile' ? 16 : 15}
          height={variant === 'mobile' ? 16 : 15}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>

        {unreadCount > 0 && (
          <span
            className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold leading-4 text-center shadow-sm pointer-events-none"
            aria-label={`${unreadCount} 条未读`}
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className="absolute right-0 top-full mt-2 w-[340px] max-w-[calc(100vw-24px)] crystal-popover rounded-2xl overflow-hidden z-50 animate-crystal"
          role="dialog"
          aria-label="通知中心"
        >
          {/* Header */}
          <div
            className="px-3.5 py-2.5 flex items-center justify-between gap-2"
            style={{ borderBottom: '1px solid var(--border-soft)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                通知中心
              </span>
              {unreadCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-500">
                  {unreadCount} 条未读
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    viewedUnreadIdsRef.current = [];
                    markAllNotificationsRead();
                  }}
                  className="text-[11px] font-semibold cursor-pointer hover:underline"
                  style={{ color: 'var(--brand)' }}
                >
                  全部已读
                </button>
              )}
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    viewedUnreadIdsRef.current = [];
                    clearAllNotifications();
                  }}
                  className="text-[11px] font-medium cursor-pointer hover:underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  清空
                </button>
              )}
            </div>
          </div>

          {/* Notification List */}
          <div className="max-h-[360px] overflow-y-auto divide-y divide-black/5 dark:divide-white/5">
            {items.length === 0 ? (
              <div className="px-5 py-9 text-center space-y-1.5">
                <div className="text-xl opacity-50">🔔</div>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  暂无通知记录
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  仅关键异常或系统提醒会触发桌面角标
                </div>
              </div>
            ) : (
              items.map((item) => {
                const cat = CATEGORY_META[item.category];
                const isCriticalUnread = !item.read && item.severity === 'critical';
                return (
                  <div
                    key={item.id}
                    onClick={() => handleItemClick(item)}
                    className="px-3.5 py-2.5 transition-colors cursor-pointer"
                    style={{
                      background: isCriticalUnread ? 'rgba(244, 63, 94, 0.06)' : 'transparent',
                    }}
                  >
                    <div className="flex items-start gap-2.5">
                      <span
                        className="mt-0.5 w-6 h-6 rounded-lg flex items-center justify-center text-xs shrink-0"
                        style={{
                          background:
                            item.severity === 'critical'
                              ? 'rgba(244, 63, 94, 0.14)'
                              : item.severity === 'success'
                                ? 'rgba(16, 185, 129, 0.14)'
                                : 'var(--glass-subtle)',
                        }}
                      >
                        {cat.icon}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {!item.read && (
                              <span
                                className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0"
                                title="未读关键提醒"
                              />
                            )}
                            <span
                              className="text-xs font-semibold truncate"
                              style={{
                                color:
                                  item.severity === 'critical' && !item.read
                                    ? '#F43F5E'
                                    : 'var(--text-primary)',
                              }}
                            >
                              {item.title}
                            </span>
                          </div>
                          <span
                            className="text-[10px] shrink-0 font-mono-num"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {formatRelativeTime(item.createdAt)}
                          </span>
                        </div>

                        {item.body && (
                          <div
                            className="mt-0.5 text-[11px] leading-relaxed break-words"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {item.body}
                          </div>
                        )}

                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-medium"
                            style={{
                              background: 'var(--glass-subtle)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {cat.label}
                            {item.severity === 'critical' ? ' · 关键' : ''}
                          </span>

                          {item.action && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void runNotificationAction(item.action!);
                              }}
                              className="text-[11px] font-semibold cursor-pointer hover:underline"
                              style={{ color: 'var(--brand)' }}
                            >
                              {item.action.label}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Footer hint */}
          {items.length > 0 && (
            <div
              className="px-3.5 py-2 text-[10px] flex items-center justify-between"
              style={{
                borderTop: '1px solid var(--border-soft)',
                color: 'var(--text-muted)',
              }}
            >
              <span>仅关键异常触发 Dock 角标</span>
              <span>关闭面板自动消标</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
