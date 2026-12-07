import type { WorkspaceEvent } from '../../shared/types.js';

interface Subscriber {
  userId: string;
  sessionId: string;
  clientId: string | null;
  send: (event: WorkspaceEvent) => void;
  close: () => void;
}

const MAX_CONNECTIONS_PER_USER = 24;

export interface RealtimeConnectionParams {
  userId: string;
  sessionId: string;
  clientId: string | null;
}

/**
 * 运行时无关的实时事件总线接口：
 * - Node：WorkspaceEventHub（内存 + SSE 订阅）
 * - Cloudflare DO：DoWebSocketEventHub（WebSocket Hibernation，Tag 按 user/session 隔离）
 */
export interface WorkspaceEventHubLike {
  publish(userId: string, event: WorkspaceEvent): void;
  broadcastAll(event: WorkspaceEvent): void;
  disconnectSession(sessionId: string): void;
  disconnectUser(userId: string): void;
  /** SSE 订阅（仅 Node 内存总线提供） */
  subscribe?(params: RealtimeConnectionParams & {
    send: (event: WorkspaceEvent) => void;
    close: () => void;
  }): () => void;
  /** WebSocket 握手（仅 DO 总线提供），返回 101 响应 */
  acceptWebSocket?(params: RealtimeConnectionParams): Response;
}

/**
 * 内存级多端实时事件总线（严格按 userId 隔离）：
 * - 只向同一账号下的其他在线客户端推送，严禁跨用户广播。
 * - 支持按 clientId 过滤回声、按 sessionId/userId 主动断开 SSE 连接。
 */
export class WorkspaceEventHub implements WorkspaceEventHubLike {
  private readonly channels = new Map<string, Set<Subscriber>>();

  subscribe(params: {
    userId: string;
    sessionId: string;
    clientId: string | null;
    send: (event: WorkspaceEvent) => void;
    close: () => void;
  }): () => void {
    let subs = this.channels.get(params.userId);
    if (!subs) {
      subs = new Set();
      this.channels.set(params.userId, subs);
    }

    // Evict oldest connection if a single user exceeds cap (e.g. stale mobile tabs)
    if (subs.size >= MAX_CONNECTIONS_PER_USER) {
      const oldest = subs.values().next().value as Subscriber | undefined;
      if (oldest) {
        subs.delete(oldest);
        try {
          oldest.close();
        } catch {
          // ignore close errors
        }
      }
    }

    const subscriber: Subscriber = {
      userId: params.userId,
      sessionId: params.sessionId,
      clientId: params.clientId,
      send: params.send,
      close: params.close,
    };
    subs.add(subscriber);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const set = this.channels.get(params.userId);
      if (!set) return;
      set.delete(subscriber);
      if (set.size === 0) {
        this.channels.delete(params.userId);
      }
    };
  }

  publish(userId: string, event: WorkspaceEvent): void {
    const subs = this.channels.get(userId);
    if (!subs || subs.size === 0) return;

    for (const sub of Array.from(subs)) {
      // Skip echoing back to the originating tab/window
      if (event.sourceClientId && sub.clientId && sub.clientId === event.sourceClientId) {
        continue;
      }
      try {
        sub.send(event);
      } catch {
        subs.delete(sub);
      }
    }

    if (subs.size === 0) {
      this.channels.delete(userId);
    }
  }

  broadcastAll(event: WorkspaceEvent): void {
    for (const userId of Array.from(this.channels.keys())) {
      this.publish(userId, event);
    }
  }

  disconnectSession(sessionId: string): void {
    for (const [userId, subs] of Array.from(this.channels.entries())) {
      for (const sub of Array.from(subs)) {
        if (sub.sessionId === sessionId) {
          subs.delete(sub);
          try {
            sub.close();
          } catch {
            // ignore
          }
        }
      }
      if (subs.size === 0) {
        this.channels.delete(userId);
      }
    }
  }

  disconnectUser(userId: string): void {
    const subs = this.channels.get(userId);
    if (!subs) return;
    this.channels.delete(userId);
    for (const sub of Array.from(subs)) {
      try {
        sub.close();
      } catch {
        // ignore
      }
    }
  }

  closeAll(): void {
    for (const subs of Array.from(this.channels.values())) {
      for (const sub of Array.from(subs)) {
        try {
          sub.close();
        } catch {
          // ignore
        }
      }
    }
    this.channels.clear();
  }

  getSubscriberCount(userId?: string): number {
    if (userId) {
      return this.channels.get(userId)?.size ?? 0;
    }
    let total = 0;
    for (const subs of this.channels.values()) {
      total += subs.size;
    }
    return total;
  }
}
