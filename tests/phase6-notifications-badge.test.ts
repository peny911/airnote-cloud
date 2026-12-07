import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetNotificationsForTest,
  clearAllNotifications,
  getNotificationSnapshot,
  installNotificationBridge,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationsRead,
  pushAppNotification,
  runNotificationAction,
} from '@client/stores/notifications';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('Notification Center & Pake Dock Badge Bridge', () => {
  beforeEach(() => {
    __resetNotificationsForTest();
  });

  it('clears stale Dock badge on startup when there are no unread critical items', () => {
    const setAppBadge = vi.fn();
    const clearAppBadge = vi.fn();
    const storage = createMemoryStorage();
    const win: Record<string, unknown> = {};

    installNotificationBridge({
      win: win as never,
      nav: { setAppBadge, clearAppBadge },
      storage,
    });

    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(getNotificationSnapshot().unreadCount).toBe(0);
  });

  it('only increments unread count and Dock badge for critical notifications', () => {
    const setAppBadge = vi.fn();
    const clearAppBadge = vi.fn();
    const storage = createMemoryStorage();
    const win: Record<string, unknown> = {};

    installNotificationBridge({
      win: win as never,
      nav: { setAppBadge, clearAppBadge },
      storage,
    });
    clearAppBadge.mockClear();

    // Success / info entries stay read-only history and never trigger Dock badge
    pushAppNotification({
      title: '附件已上传',
      body: 'spec.pdf',
      category: 'attachment',
      severity: 'success',
    });
    pushAppNotification({
      title: '已导出应用专用备份',
      body: 'backup.airnote',
      category: 'backup',
      severity: 'success',
    });

    expect(getNotificationSnapshot().items).toHaveLength(2);
    expect(getNotificationSnapshot().unreadCount).toBe(0);
    expect(setAppBadge).not.toHaveBeenCalled();

    // Critical entries increment unread and sync exact count to Dock badge
    const crit1 = pushAppNotification({
      title: '云端同步保存失败',
      body: '网络不可用',
      category: 'sync',
      severity: 'critical',
    });
    expect(getNotificationSnapshot().unreadCount).toBe(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(1);

    const crit2 = pushAppNotification({
      title: '导出备份失败',
      body: '磁盘空间不足',
      category: 'backup',
      severity: 'critical',
    });
    expect(getNotificationSnapshot().unreadCount).toBe(2);
    expect(setAppBadge).toHaveBeenLastCalledWith(2);

    markNotificationRead(crit1.id);
    expect(getNotificationSnapshot().unreadCount).toBe(1);
    expect(setAppBadge).toHaveBeenLastCalledWith(1);

    markNotificationsRead([crit2.id]);
    expect(getNotificationSnapshot().unreadCount).toBe(0);
    expect(clearAppBadge).toHaveBeenCalled();
  });

  it('intercepts Pake Notification & late-bound pakeToast and deduplicates download failures into 1 badge', async () => {
    const setAppBadge = vi.fn();
    const clearAppBadge = vi.fn();
    const invoke = vi.fn().mockResolvedValue(undefined);
    const nativeToastCalls: Array<[string, string | undefined]> = [];
    const storage = createMemoryStorage();
    const win: Record<string, unknown> = {
      __PAKE_NATIVE__: { core: { invoke } },
    };

    installNotificationBridge({
      win: win as never,
      nav: { setAppBadge, clearAppBadge },
      storage,
    });
    setAppBadge.mockClear();
    clearAppBadge.mockClear();

    // Simulate Pake's toast.js defining window.pakeToast on DOMContentLoaded AFTER main.tsx
    win.pakeToast = (msg: string, action?: string) => {
      nativeToastCalls.push([msg, action]);
    };

    const pakeToast = win.pakeToast as (msg: string, action?: string) => void;
    const NotifCtor = win.Notification as unknown as new (
      title: string,
      opts?: NotificationOptions,
    ) => Notification;

    // 1. Start toast is ignored
    pakeToast('开始下载中~');
    expect(getNotificationSnapshot().items).toHaveLength(0);
    expect(setAppBadge).not.toHaveBeenCalled();

    // 2. Download failure fires BOTH pakeToast and new Notification -> merged into 1 critical entry & badge 1
    pakeToast('下载失败~');
    new NotifCtor('下载错误', { body: '下载失败: secret.pdf' });

    const snapAfterFail = getNotificationSnapshot();
    expect(snapAfterFail.items).toHaveLength(1);
    expect(snapAfterFail.unreadCount).toBe(1);
    expect(snapAfterFail.items[0].category).toBe('download');
    expect(snapAfterFail.items[0].body).toBe('下载失败: secret.pdf');
    expect(setAppBadge).toHaveBeenLastCalledWith(1);
    expect(setAppBadge).not.toHaveBeenCalledWith(2);

    // 3. Download success records history without incrementing Dock badge and supports reveal action
    pakeToast('下载成功，点击在文件夹中显示~', 'reveal_download');
    const snapAfterOk = getNotificationSnapshot();
    expect(snapAfterOk.items).toHaveLength(2);
    expect(snapAfterOk.unreadCount).toBe(1);
    expect(snapAfterOk.items[0].severity).toBe('success');
    expect(snapAfterOk.items[0].read).toBe(true);
    expect(snapAfterOk.items[0].action?.type).toBe('reveal_download');

    const ok = await runNotificationAction(snapAfterOk.items[0].action!);
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('reveal_download');

    // Original pakeToast still received all calls
    expect(nativeToastCalls).toHaveLength(3);

    // Mark all read clears Dock badge
    markAllNotificationsRead();
    expect(getNotificationSnapshot().unreadCount).toBe(0);
    expect(clearAppBadge).toHaveBeenCalled();

    clearAllNotifications();
    expect(getNotificationSnapshot().items).toHaveLength(0);
  });

  it('persists unread critical notifications across reloads and restores exact Dock badge count', () => {
    const storage = createMemoryStorage();
    const setAppBadge1 = vi.fn();
    const clearAppBadge1 = vi.fn();

    installNotificationBridge({
      win: {} as never,
      nav: { setAppBadge: setAppBadge1, clearAppBadge: clearAppBadge1 },
      storage,
    });

    pushAppNotification({
      title: '检测到多端编辑冲突',
      body: '页面「会议纪要」在另一设备更新',
      category: 'sync',
      severity: 'critical',
    });

    // Simulate full page reload
    __resetNotificationsForTest();
    const setAppBadge2 = vi.fn();
    const clearAppBadge2 = vi.fn();

    installNotificationBridge({
      win: {} as never,
      nav: { setAppBadge: setAppBadge2, clearAppBadge: clearAppBadge2 },
      storage,
    });

    expect(getNotificationSnapshot().items).toHaveLength(1);
    expect(getNotificationSnapshot().unreadCount).toBe(1);
    expect(setAppBadge2).toHaveBeenCalledWith(1);
    expect(clearAppBadge2).not.toHaveBeenCalled();
  });
});
