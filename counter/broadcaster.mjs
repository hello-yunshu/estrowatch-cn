// 运行时适配层：只做 Cloudflare Durable Object 的入口与 WebSocket Hibernation 接线。
// 必须继承 DurableObject，stub.publish()/stub.snapshot() 这类 RPC 才在真实运行时可用。
import { DurableObject } from 'cloudflare:workers';
import { WishBroadcastCore } from './broadcast-core.mjs';

export class WishBroadcaster extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new WishBroadcastCore(ctx, env);
  }

  // RPC：D1 提交成功后广播最新权威值；D1 已提交即成功，这里失败只影响实时性。
  async publish(count, updatedAt) {
    return this.core.publish(count, updatedAt);
  }

  async snapshot() {
    return this.core.snapshot();
  }

  async alarm() {
    return this.core.alarm();
  }

  // WebSocket 升级：Worker 已完成 Origin/方法/限流校验，这里再做内部门闩与来源复核。
  async fetch(request) {
    const verdict = await this.core.upgrade(request);
    if (verdict.error) {
      const json = ['live disabled', 'live full', 'sync unavailable'].includes(verdict.error);
      return new Response(json ? JSON.stringify({ error: verdict.error }) : verdict.error, {
        status: verdict.status,
        headers: {
          ...(json ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
          ...(verdict.retry ? { 'Retry-After': String(verdict.retry) } : {}),
        },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    // 首帧给出可靠的当前权威汇总；即使后续广播都失败，客户端也已经对齐。
    try {
      server.send(
        JSON.stringify({
          type: 'count',
          count: verdict.count,
          updatedAt: verdict.updatedAt || new Date().toISOString(),
        })
      );
    } catch {}
    return new Response(null, { status: 101, webSocket: client });
  }

  // 客户端不需要发送任何消息；收到即视为异常客户端并断开（同时避免消息计费）。
  async webSocketMessage(ws) {
    this.core.onMessage(ws);
  }

  async webSocketClose(ws, code, reason) {
    this.core.onClose(ws, code, reason);
  }

  async webSocketError(ws) {
    this.core.onError(ws);
  }
}
