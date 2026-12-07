import type { WorkspaceEvent } from '../../../shared/types.js';
import type {
  RealtimeConnectionParams,
  WorkspaceEventHubLike,
} from '../../realtime/event-hub.js';

const MAX_CONNECTIONS_PER_USER = 24;

export interface WsClientMeta {
  userId: string;
  sessionId: string;
  clientId: string | null;
  connectedAt: number;
}

export const WS_CLOSE_SESSION_REVOKED = 4001;
export const WS_CLOSE_ACCOUNT_DISABLED = 4003;
export const WS_CLOSE_TOO_MANY = 4008;

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // 已关闭
  }
}

function safeSend(ws: WebSocket, payload: string): void {
  try {
    ws.send(payload);
  } catch {
    // 连接已断开，等待 webSocketClose 回调清理
  }
}

/**
 * Durable Object WebSocket Hibernation 实时事件总线：
 * - 每条连接打上 `u:<userId>` 与 `s:<sessionId>` 两个 Tag，广播只按 Tag 取连接，严格用户隔离；
 * - 心跳 'ping' 由 setWebSocketAutoResponse 在边缘自动答复 'pong'，不唤醒 DO；
 * - 连接元数据经 serializeAttachment 持久化，DO 休眠唤醒后仍可正确过滤回声。
 */
export class DoWebSocketEventHub implements WorkspaceEventHubLike {
  constructor(private readonly ctx: DurableObjectState) {}

  acceptWebSocket(params: RealtimeConnectionParams): Response {
    const existing = this.ctx.getWebSockets(`u:${params.userId}`);
    if (existing.length >= MAX_CONNECTIONS_PER_USER) {
      const sorted = existing
        .map((ws) => ({ ws, meta: ws.deserializeAttachment() as WsClientMeta | null }))
        .sort((a, b) => (a.meta?.connectedAt ?? 0) - (b.meta?.connectedAt ?? 0));
      for (const { ws } of sorted.slice(0, existing.length - MAX_CONNECTIONS_PER_USER + 1)) {
        safeClose(ws, WS_CLOSE_TOO_MANY, 'Too many connections');
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [`u:${params.userId}`, `s:${params.sessionId}`]);
    const meta: WsClientMeta = { ...params, connectedAt: Date.now() };
    server.serializeAttachment(meta);
    safeSend(server, JSON.stringify({ kind: 'connected', clientId: params.clientId, timestamp: meta.connectedAt }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private sendTo(sockets: WebSocket[], event: WorkspaceEvent): void {
    const payload = JSON.stringify({ kind: 'workspace', event });
    for (const ws of sockets) {
      const meta = ws.deserializeAttachment() as WsClientMeta | null;
      if (event.sourceClientId && meta?.clientId === event.sourceClientId) continue;
      safeSend(ws, payload);
    }
  }

  publish(userId: string, event: WorkspaceEvent): void {
    this.sendTo(this.ctx.getWebSockets(`u:${userId}`), event);
  }

  broadcastAll(event: WorkspaceEvent): void {
    this.sendTo(this.ctx.getWebSockets(), event);
  }

  disconnectSession(sessionId: string): void {
    for (const ws of this.ctx.getWebSockets(`s:${sessionId}`)) {
      safeClose(ws, WS_CLOSE_SESSION_REVOKED, 'Session revoked');
    }
  }

  disconnectUser(userId: string): void {
    for (const ws of this.ctx.getWebSockets(`u:${userId}`)) {
      safeClose(ws, WS_CLOSE_ACCOUNT_DISABLED, 'Account disabled');
    }
  }

  getConnectionCount(userId?: string): number {
    return this.ctx.getWebSockets(userId ? `u:${userId}` : undefined).length;
  }
}

/** webSocketClose 回调：1005/1006 等保留码不能传给 close()，否则抛 InvalidAccessError。 */
export function closeCodeForEcho(code: number): number {
  return code === 1005 || code === 1006 || code === 1015 || code < 1000 || code > 4999 ? 1000 : code;
}
