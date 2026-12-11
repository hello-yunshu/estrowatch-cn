// 全站唯一的 SQLite-backed Durable Object：只负责实时广播计数，不是第二套计数数据库。
// 权威值始终在 D1；这里只缓存最近一次已知值、广播节流状态和尾批补偿标记。
// 使用 WebSocket Hibernation API：空闲连接不占常驻内存，也不跑定时器。
const THROTTLE = 1000; // 广播最多每秒一次
const STALE = 60000; // 已知值超过 60s 未与 D1 对齐则重读一次
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;

// 不继承 DurableObject 基类：只用到 ctx/env，这样同一份代码可以在 node 里跑单元测试。
export class WishBroadcaster {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS meta (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           count INTEGER,
           updated TEXT,
           pending INTEGER NOT NULL DEFAULT 0,
           broadcast_at INTEGER NOT NULL DEFAULT 0,
           next_at INTEGER NOT NULL DEFAULT 0,
           sync_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      ctx.storage.sql.exec('INSERT OR IGNORE INTO meta (id) VALUES (1)');
    });
  }

  meta() {
    const [row = {}] = this.ctx.storage.sql
      .exec('SELECT count, updated, pending, broadcast_at, next_at, sync_at FROM meta WHERE id = 1')
      .toArray();
    return {
      count: Number.isSafeInteger(row.count) ? row.count : null,
      updated: typeof row.updated === 'string' ? row.updated : null,
      pending: row.pending === 1,
      broadcastAt: Number(row.broadcast_at) || 0,
      nextAt: Number(row.next_at) || 0,
      syncAt: Number(row.sync_at) || 0,
    };
  }

  maxLive() {
    const n = Number(this.env.MAX_LIVE);
    return Number.isSafeInteger(n) && n > 0 ? n : 1000;
  }

  origins() {
    return String(this.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // 只在必要时读 D1：冷启动、已知值为空，或已知值已经过旧。
  async align(force = false) {
    const s = this.meta();
    if (s.count !== null && !force && Date.now() - s.syncAt < STALE) return s.count;
    let count;
    try {
      const row = await this.env.DB.prepare('SELECT count FROM total WHERE id = 1').first();
      count = row && Number.isSafeInteger(row.count) ? row.count : undefined;
    } catch {
      return s.count;
    }
    if (count === undefined) return s.count;
    // D1 只会单调增长：不因为某次读到旧副本而把已知值降回去。
    const next = s.count === null ? count : Math.max(s.count, count);
    this.ctx.storage.sql.exec(
      'UPDATE meta SET count = ?1, updated = COALESCE(updated, ?2), sync_at = ?3 WHERE id = 1',
      next,
      s.updated || new Date().toISOString(),
      Date.now()
    );
    return next;
  }

  // Worker 在 D1 提交成功后调用；广播失败不影响写入结果，由后续写入、Alarm 或 cron 补偿。
  async publish(count, updatedAt) {
    if (!Number.isSafeInteger(count) || count < 0) return { ok: false, skipped: 'invalid' };
    const stamp = typeof updatedAt === 'string' && updatedAt ? updatedAt : new Date().toISOString();
    const s = this.meta();
    if (s.count !== null && count < s.count) return { ok: true, skipped: 'older' };
    // 值没变就不广播（幂等重放会带新的时间戳，但那不是新事实）。
    if (s.count === count && !s.pending) return { ok: true, skipped: 'same' };

    const now = Date.now();
    this.ctx.storage.sql.exec(
      'UPDATE meta SET count = ?1, updated = ?2, pending = 1, sync_at = COALESCE(NULLIF(sync_at, 0), ?3) WHERE id = 1',
      count,
      stamp,
      now
    );
    if (now >= s.nextAt) {
      this.emit(count, stamp, now);
      return { ok: true, sent: true };
    }
    // 落在节流窗口内：留一个 Alarm 把最后一批补发出去，不靠常驻定时器。
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) await this.ctx.storage.setAlarm(s.nextAt);
    return { ok: true, queued: true };
  }

  // 供 /count.json 在 D1 读取异常时兜底，不承担权威值。
  async snapshot() {
    const count = await this.align(false);
    const s = this.meta();
    return { count, updatedAt: s.updated };
  }

  emit(count, updatedAt, now) {
    const message = JSON.stringify({ type: 'count', count, updatedAt });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        try {
          ws.close(CLOSE_POLICY, 'send failed');
        } catch {}
      }
    }
    this.ctx.storage.sql.exec(
      'UPDATE meta SET pending = 0, broadcast_at = ?1, next_at = ?2 WHERE id = 1',
      now,
      now + THROTTLE
    );
  }

  // 尾批补偿：节流窗口结束时把最后一次写入播出去；没有待播内容就不留 Alarm。
  async alarm() {
    const s = this.meta();
    if (!s.pending || s.count === null) return;
    const now = Date.now();
    if (now < s.nextAt) {
      await this.ctx.storage.setAlarm(s.nextAt);
      return;
    }
    this.emit(s.count, s.updated || new Date().toISOString(), now);
  }

  // 只接受经由 Worker 转发的升级请求：DO 没有公网路由，这里再加一道内部门闩与来源复核。
  async fetch(request) {
    if (request.headers.get('x-ew-live') !== '1') return new Response('forbidden', { status: 403 });
    if (request.method !== 'GET') return new Response('method', { status: 405 });
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('upgrade required', { status: 426 });
    }
    if (new URL(request.url).pathname !== '/live') return new Response('path', { status: 404 });
    const origin = request.headers.get('x-ew-origin');
    if (!origin || !this.origins().includes(origin)) return new Response('origin', { status: 403 });
    if (String(this.env.LIVE_ENABLED || 'true') === 'false') {
      return new Response(JSON.stringify({ error: 'live disabled' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' },
      });
    }
    if (this.ctx.getWebSockets().length >= this.maxLive()) {
      return new Response(JSON.stringify({ error: 'live full' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '30' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // 这是本轮唤醒后的第一个连接：强制回源 D1，保证冷启动/休眠恢复/重新部署后不会拿旧值糊弄人。
    const warm = this.ctx.getWebSockets().length > 0;
    this.ctx.acceptWebSocket(server);

    const count = await this.align(!warm);
    if (count !== null) {
      const s = this.meta();
      try {
        server.send(
          JSON.stringify({ type: 'count', count, updatedAt: s.updated || new Date().toISOString() })
        );
      } catch {}
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // 客户端不需要发送任何消息；收到即视为异常客户端并断开（同时避免消息计费）。
  async webSocketMessage(ws) {
    try {
      ws.close(CLOSE_POLICY, 'no client messages');
    } catch {}
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code === 1005 || code === 1006 ? CLOSE_NORMAL : code, reason);
    } catch {}
  }

  async webSocketError(ws) {
    try {
      ws.close(CLOSE_NORMAL, 'error');
    } catch {}
  }
}
