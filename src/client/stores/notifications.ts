import { useSyncExternalStore } from 'react';

export type NotificationCategory = 'system' | 'download' | 'sync' | 'attachment' | 'backup';
export type NotificationSeverity = 'critical' | 'info' | 'success';
export type NotificationSource = 'pake' | 'web' | 'airnote';

export interface NotificationAction {
  label: string;
  type: 'reveal_download';
}

export interface AppNotificationItem {
  id: string;
  title: string;
  body?: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  source: NotificationSource;
  createdAt: number;
  read: boolean;
  action?: NotificationAction;
  dedupeKey?: string;
}

export interface PushNotificationInput {
  title: string;
  body?: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  source?: NotificationSource;
  /** Defaults to `false` for `critical` (triggers Dock badge), and `true` for `info`/`success` (history only). */
  read?: boolean;
  action?: NotificationAction;
  dedupeKey?: string;
  createdAt?: number;
}

export interface NotificationSnapshot {
  items: AppNotificationItem[];
  unreadCount: number;
}

type PakeToastFn = (msg: string, action?: string) => void;

interface BridgeWindow {
  Notification?: typeof Notification;
  pakeToast?: PakeToastFn;
  __PAKE_NATIVE__?: {
    core?: {
      invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
}

interface BridgeNavigator {
  setAppBadge?: (count?: number) => Promise<void> | void;
  clearAppBadge?: () => Promise<void> | void;
}

export interface NotificationBridgeEnv {
  win?: BridgeWindow;
  nav?: BridgeNavigator;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

const STORAGE_KEY = 'airnote-notifications-v1';
const MAX_ITEMS = 30;
const DEDUPE_WINDOW_MS = 5000;

let items: AppNotificationItem[] = [];
let snapshot: NotificationSnapshot = { items: [], unreadCount: 0 };
const listeners = new Set<() => void>();

let bridgeInstalled = false;
let activeStorage: Pick<Storage, 'getItem' | 'setItem'> | null = null;
let nativeSetAppBadge: ((count?: number) => Promise<void> | void) | null = null;
let nativeClearAppBadge: (() => Promise<void> | void) | null = null;
let activeWin: BridgeWindow | null = null;

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

function makeId(): string {
  return `ntf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isValidCategory(v: unknown): v is NotificationCategory {
  return v === 'system' || v === 'download' || v === 'sync' || v === 'attachment' || v === 'backup';
}

function isValidSeverity(v: unknown): v is NotificationSeverity {
  return v === 'critical' || v === 'info' || v === 'success';
}

function isValidSource(v: unknown): v is NotificationSource {
  return v === 'pake' || v === 'web' || v === 'airnote';
}

function loadFromStorage(storage: Pick<Storage, 'getItem' | 'setItem'> | null): AppNotificationItem[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is AppNotificationItem => {
        if (!entry || typeof entry !== 'object') return false;
        const item = entry as Record<string, unknown>;
        return (
          typeof item.id === 'string' &&
          typeof item.title === 'string' &&
          typeof item.createdAt === 'number' &&
          typeof item.read === 'boolean' &&
          isValidCategory(item.category) &&
          isValidSeverity(item.severity) &&
          isValidSource(item.source)
        );
      })
      .slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
}

function saveToStorage(storage: Pick<Storage, 'getItem' | 'setItem'> | null, nextItems: AppNotificationItem[]): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(nextItems.slice(0, MAX_ITEMS)));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function computeUnreadCount(list: AppNotificationItem[]): number {
  let count = 0;
  for (const item of list) {
    if (!item.read) count += 1;
  }
  return count;
}

function syncDockBadge(unreadCount: number): void {
  try {
    if (unreadCount > 0) {
      if (nativeSetAppBadge) {
        void Promise.resolve(nativeSetAppBadge(unreadCount)).catch(() => {});
      }
    } else if (nativeClearAppBadge) {
      void Promise.resolve(nativeClearAppBadge()).catch(() => {});
    }
  } catch {
    // Never let Dock badge errors disrupt app UI
  }
}

function commit(nextItems: AppNotificationItem[], syncBadge = true): void {
  items = nextItems.slice(0, MAX_ITEMS);
  const unreadCount = computeUnreadCount(items);
  snapshot = { items, unreadCount };
  saveToStorage(activeStorage ?? getDefaultStorage(), items);
  if (syncBadge) {
    syncDockBadge(unreadCount);
  }
  for (const listener of listeners) {
    listener();
  }
}

function hydrateIfNeeded(): void {
  if (items.length > 0 || bridgeInstalled) return;
  const storage = activeStorage ?? getDefaultStorage();
  const loaded = loadFromStorage(storage);
  if (loaded.length > 0) {
    items = loaded;
    snapshot = { items, unreadCount: computeUnreadCount(items) };
  }
}

export function getNotificationSnapshot(): NotificationSnapshot {
  hydrateIfNeeded();
  return snapshot;
}

export function subscribeNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotifications(): NotificationSnapshot {
  return useSyncExternalStore(subscribeNotifications, getNotificationSnapshot, getNotificationSnapshot);
}

/**
 * Push a notification into the in-app bell center.
 * Only `critical` notifications default to unread (and therefore trigger the macOS Dock badge).
 * `success` and `info` notifications default to read history entries and never trigger the Dock badge.
 */
export function pushAppNotification(input: PushNotificationInput): AppNotificationItem {
  hydrateIfNeeded();
  const now = input.createdAt ?? Date.now();
  const title = input.title.trim() || '应用通知';
  const body = input.body?.trim() || undefined;
  const read = input.read ?? input.severity !== 'critical';
  const source: NotificationSource = input.source ?? 'airnote';

  if (input.dedupeKey) {
    const existingIdx = items.findIndex(
      (item) => item.dedupeKey === input.dedupeKey && Math.abs(now - item.createdAt) <= DEDUPE_WINDOW_MS,
    );
    if (existingIdx !== -1) {
      const existing = items[existingIdx];
      // Prefer the richer body when merging e.g. generic pakeToast("下载失败~") + Notification("下载失败: foo.pdf")
      const mergedBody =
        body && (!existing.body || body.length >= existing.body.length) ? body : existing.body;
      const mergedTitle =
        existing.title === '文件下载失败' && title && title !== '文件下载失败' ? title : existing.title;
      const merged: AppNotificationItem = {
        ...existing,
        title: mergedTitle,
        body: mergedBody,
        createdAt: now,
        read: existing.read && read,
        action: input.action ?? existing.action,
      };
      const next = [merged, ...items.filter((_, idx) => idx !== existingIdx)];
      commit(next, true);
      return merged;
    }
  }

  const nextItem: AppNotificationItem = {
    id: makeId(),
    title,
    body,
    category: input.category,
    severity: input.severity,
    source,
    createdAt: now,
    read,
    action: input.action,
    dedupeKey: input.dedupeKey,
  };

  commit([nextItem, ...items], true);
  return nextItem;
}

export function markNotificationRead(id: string): void {
  hydrateIfNeeded();
  let changed = false;
  const next = items.map((item) => {
    if (item.id === id && !item.read) {
      changed = true;
      return { ...item, read: true };
    }
    return item;
  });
  if (changed) {
    commit(next, true);
  }
}

export function markNotificationsRead(ids: string[]): void {
  if (ids.length === 0) return;
  hydrateIfNeeded();
  const idSet = new Set(ids);
  let changed = false;
  const next = items.map((item) => {
    if (idSet.has(item.id) && !item.read) {
      changed = true;
      return { ...item, read: true };
    }
    return item;
  });
  if (changed) {
    commit(next, true);
  }
}

export function markAllNotificationsRead(): void {
  hydrateIfNeeded();
  const hasUnread = items.some((item) => !item.read);
  if (!hasUnread) {
    // Still ensure Dock badge is cleared in case of any external drift
    syncDockBadge(0);
    return;
  }
  commit(
    items.map((item) => (item.read ? item : { ...item, read: true })),
    true,
  );
}

export function clearAllNotifications(): void {
  commit([], true);
}

export async function runNotificationAction(action: NotificationAction): Promise<boolean> {
  if (action.type === 'reveal_download') {
    const invoke = activeWin?.__PAKE_NATIVE__?.core?.invoke;
    if (typeof invoke === 'function') {
      try {
        await invoke('reveal_download');
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

function classifyPakeToast(msg: string, action?: string): PushNotificationInput | null {
  const normalized = msg.trim();
  if (!normalized) return null;

  // Ignore transient "start downloading" toast
  if (/开始下载|start downloading/i.test(normalized)) {
    return null;
  }

  // Failure / directory write error -> critical (triggers Dock badge, deduped with Pake Notification)
  if (/下载失败|无法保存到下载目录|download failed|cannot save to the download/i.test(normalized)) {
    return {
      title: '文件下载失败',
      body: normalized,
      category: 'download',
      severity: 'critical',
      source: 'pake',
      dedupeKey: 'pake:download-error',
    };
  }

  // Download completed -> read-only history entry (never triggers Dock badge)
  if (/下载成功|download successful/i.test(normalized)) {
    return {
      title: '文件下载完成',
      body: normalized.replace(/~$/, ''),
      category: 'download',
      severity: 'success',
      source: 'pake',
      read: true,
      action: action === 'reveal_download' ? { label: '在文件夹中显示', type: 'reveal_download' } : undefined,
    };
  }

  return null;
}

function isDownloadErrorNotification(title: string, body?: string): boolean {
  const combined = `${title} ${body ?? ''}`;
  return /下载错误|下载失败|download error|download failed/i.test(combined);
}

/**
 * Intercept Pake / Web Notification, Badging API, and Pake download toasts so that:
 * 1. All critical notifications are captured inside the AirNote bell center.
 * 2. The macOS Dock badge is strictly synchronized 1:1 with the bell's unread critical count.
 * 3. Reloading the page immediately reconciles/clears any stale Pake Dock badge.
 */
export function installNotificationBridge(env?: NotificationBridgeEnv): void {
  if (bridgeInstalled && !env) return;

  const win: BridgeWindow | undefined =
    env?.win ?? (typeof window !== 'undefined' ? (window as unknown as BridgeWindow) : undefined);
  const nav: BridgeNavigator | undefined =
    env?.nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as BridgeNavigator) : undefined);
  activeStorage = env?.storage !== undefined ? env.storage : getDefaultStorage();
  activeWin = win ?? null;

  // Hydrate persisted notifications before syncing Dock badge
  const loaded = loadFromStorage(activeStorage);
  items = loaded;
  snapshot = { items, unreadCount: computeUnreadCount(items) };

  // Save native / Pake badging hooks before wrapping them
  nativeSetAppBadge =
    nav && typeof nav.setAppBadge === 'function' ? nav.setAppBadge.bind(nav) : null;
  nativeClearAppBadge =
    nav && typeof nav.clearAppBadge === 'function' ? nav.clearAppBadge.bind(nav) : null;

  // Wrap window.Notification so Pake's showDownloadError (and any Web Notification) routes to the bell
  if (win) {
    const existingPerm =
      win.Notification && typeof win.Notification.permission === 'string'
        ? win.Notification.permission
        : 'granted';
    let permissionState: NotificationPermission = existingPerm;

    const BaseTarget =
      typeof EventTarget === 'function'
        ? EventTarget
        : (class FallbackTarget {
            addEventListener() {}
            removeEventListener() {}
            dispatchEvent() {
              return true;
            }
          } as unknown as typeof EventTarget);

    class AirNoteManagedNotification extends BaseTarget {
      readonly title: string;
      readonly body: string;
      readonly tag: string;
      readonly data: unknown;
      readonly dir: NotificationDirection;
      readonly lang: string;
      readonly silent: boolean;
      readonly requireInteraction: boolean;
      readonly timestamp: number;
      readonly icon: string;

      onclick: ((this: Notification, ev: Event) => unknown) | null = null;
      onclose: ((this: Notification, ev: Event) => unknown) | null = null;
      onerror: ((this: Notification, ev: Event) => unknown) | null = null;
      onshow: ((this: Notification, ev: Event) => unknown) | null = null;

      constructor(title: string, options?: NotificationOptions) {
        super();
        const opts = options ?? {};
        this.title = title === undefined ? '' : String(title);
        this.body = opts.body ?? '';
        this.tag = opts.tag ?? '';
        this.data = opts.data ?? null;
        this.dir = opts.dir ?? 'auto';
        this.lang = opts.lang ?? '';
        this.silent = opts.silent ?? false;
        this.requireInteraction = opts.requireInteraction ?? false;
        this.timestamp = Date.now();
        this.icon = opts.icon ?? '';

        const isDownloadErr = isDownloadErrorNotification(this.title, this.body);
        pushAppNotification({
          title: this.title || '系统通知',
          body: this.body || undefined,
          category: isDownloadErr ? 'download' : 'system',
          severity: 'critical',
          source: isDownloadErr ? 'pake' : 'web',
          dedupeKey: isDownloadErr ? 'pake:download-error' : this.tag ? `web:tag:${this.tag}` : undefined,
        });

        queueMicrotask(() => {
          const ev = typeof Event === 'function' ? new Event('show') : ({ type: 'show' } as Event);
          this.dispatchEvent(ev);
          this.onshow?.call(this as unknown as Notification, ev);
        });
      }

      close(): void {
        queueMicrotask(() => {
          const ev = typeof Event === 'function' ? new Event('close') : ({ type: 'close' } as Event);
          this.dispatchEvent(ev);
          this.onclose?.call(this as unknown as Notification, ev);
        });
      }

      static get permission(): NotificationPermission {
        return permissionState;
      }

      static set permission(next: NotificationPermission) {
        permissionState = next;
      }

      static requestPermission(
        callback?: NotificationPermissionCallback,
      ): Promise<NotificationPermission> {
        if (typeof callback === 'function') {
          callback(permissionState);
        }
        return Promise.resolve(permissionState);
      }
    }

    try {
      Object.defineProperty(win, 'Notification', {
        configurable: true,
        writable: true,
        value: AirNoteManagedNotification,
      });
    } catch {
      // Ignore if environment makes window.Notification non-configurable
    }

    // Intercept window.pakeToast whether Pake's toast.js defines it before OR after main.tsx executes
    let rawPakeToast: PakeToastFn | undefined =
      typeof win.pakeToast === 'function' ? win.pakeToast : undefined;

    const createWrappedPakeToast = (target: PakeToastFn): PakeToastFn => {
      return (msg: string, action?: string) => {
        try {
          target(msg, action);
        } finally {
          const entry = classifyPakeToast(String(msg ?? ''), action);
          if (entry) {
            pushAppNotification(entry);
          }
        }
      };
    };

    let wrappedPakeToast: PakeToastFn | undefined = rawPakeToast
      ? createWrappedPakeToast(rawPakeToast)
      : undefined;

    try {
      Object.defineProperty(win, 'pakeToast', {
        configurable: true,
        enumerable: true,
        get() {
          return wrappedPakeToast;
        },
        set(fn: PakeToastFn | undefined) {
          rawPakeToast = typeof fn === 'function' ? fn : undefined;
          wrappedPakeToast = rawPakeToast ? createWrappedPakeToast(rawPakeToast) : undefined;
        },
      });
    } catch {
      // Ignore if non-configurable
    }
  }

  // Wrap navigator.setAppBadge / clearAppBadge so external callers route through the bell
  if (nav) {
    const managedSetAppBadge = (count?: number): Promise<void> => {
      if (count === undefined || (typeof count === 'number' && Number.isFinite(count) && count > 0)) {
        pushAppNotification({
          title: '桌面角标提醒',
          body: count === undefined ? '收到新的角标提示' : `收到 ${Math.floor(count)} 条角标提醒`,
          category: 'system',
          severity: 'critical',
          source: 'web',
          dedupeKey: 'external:badge',
        });
      } else {
        syncDockBadge(snapshot.unreadCount);
      }
      return Promise.resolve();
    };

    const managedClearAppBadge = (): Promise<void> => {
      syncDockBadge(snapshot.unreadCount);
      return Promise.resolve();
    };

    try {
      Object.defineProperty(nav, 'setAppBadge', {
        configurable: true,
        writable: true,
        value: managedSetAppBadge,
      });
      Object.defineProperty(nav, 'clearAppBadge', {
        configurable: true,
        writable: true,
        value: managedClearAppBadge,
      });
    } catch {
      // Ignore if read-only in this browser
    }
  }

  bridgeInstalled = true;

  // Immediately reconcile Dock badge on page load (fixes stuck Pake badge after reload)
  syncDockBadge(snapshot.unreadCount);
}

/** Test-only helper to reset singleton module state between test cases. */
export function __resetNotificationsForTest(): void {
  items = [];
  snapshot = { items: [], unreadCount: 0 };
  listeners.clear();
  bridgeInstalled = false;
  activeStorage = null;
  nativeSetAppBadge = null;
  nativeClearAppBadge = null;
  activeWin = null;
}
