// 广播核心逻辑：不依赖 cloudflare:workers，可在 Node 下用 node:sqlite 直接验证 SQL 与状态机。
// 权威值始终在 D1；这里只保存「最新已知权威值 / 最后已广播值 / 待播标记」，不是第二套计数库。
const THROTTLE = 1000; // 广播最多每秒一次
const STALE = 60000; // 已知值超过 60s 未与 D1 对齐则强制回源
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;

// 单条语句完成「单调合并 + 待播重算」：所有写入都走它，避免 await 之后用旧快照覆盖新值。
const MERGE = `UPDATE meta
   SET updated = CASE WHEN ?1 > COALESCE(count, -1) THEN ?2 ELSE updated END,
       count   = MAX(COALESCE(count, -1), ?1),
       sync_at = ?3,
       pending = CASE WHEN MAX(COALESCE(count, -1), ?1) <> COALESCE(emitted, -1) THEN 1 ELSE 0 END
 WHERE id = 1`;

export class WishBroadcastCore {
  constructor(ctx, env, now = () => Date.now()) {
    this.ctx = ctx;
    this.env = env;
    this.now = now;
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS meta (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           count INTEGER,
           updated TEXT,
           emitted INTEGER,
           pending INTEGER NOT NULL DEFAULT 0,
           broadcast_at INTEGER NOT NULL DEFAULT 0,
           next_at INTEGER NOT NULL DEFAULT 0,
           sync_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // 旧版本 DO 缓存表没有 emitted：补列即可，不重建对象、不动任何计数。
      try {
        ctx.storage.sql.exec('ALTER TABLE meta ADD COLUMN emitted INTEGER');
      } catch {}
      ctx.storage.sql.exec('INSERT OR IGNORE INTO meta (id) VALUES (1)');
    });
  }

  enabled() {
    return String(this.env.LIVE_ENABLED || 'true') !== 'false';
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

  meta() {
    const [row = {}] = this.ctx.storage.sql
      .exec('SELECT count, updated, emitted, pending, broadcast_at, next_at, sync_at FROM meta WHERE id = 1')
      .toArray();
    return {
      known: Number.isSafeInteger(row.count) ? row.count : null,
      updated: typeof row.updated === 'string' && row.updated ? row.updated : null,
      emitted: Number.isSafeInteger(row.emitted) ? row.emitted : null,
      pending: row.pending === 1,
      broadcastAt: Number(row.broadcast_at) || 0,
      nextAt: Number(row.next_at) || 0,
      syncAt: Number(row.sync_at) || 0,
    };
  }

  // 只在必要时读 D1：冷启动、强制对齐，或已知值过旧。await 之后用单语句合并，绝不回退。
  async align(force = false) {
    const before = this.meta();
    if (before.known !== null && !force && before.syncAt && this.now() - before.syncAt < STALE)
      return before.known;
    let count;
    let ok = false;
    try {
      const row = await this.env.DB.prepare('SELECT count FROM total WHERE id = 1').first();
      if (row && Number.isSafeInteger(row.count)) {
        count = row.count;
        ok = true;
      }
    } catch {}
    if (!ok) return this.meta().known; // 回源失败：保留旧值，明确由调用方决定是否降级
    this.merge(count, new Date().toISOString(), this.now());
    const after = this.meta();
    // align 拿到比已广播值更新的权威值时必须补播，否则后续 publish 会以“同值”跳过。
    if (after.known !== null && after.known !== after.emitted) await this.maybeEmit();
    return after.known;
  }

  merge(count, updatedAt, at) {
    this.ctx.storage.sql.exec(MERGE, count, updatedAt, at);
  }

  // Worker 在 D1 提交成功后调用。返回是否需要/是否已广播，失败不影响写入结果。
  async publish(count, updatedAt) {
    if (!Number.isSafeInteger(count) || count < 0) return { ok: false, skipped: 'invalid' };
    const s = this.meta();
    if (s.known !== null && count < s.known) return { ok: true, skipped: 'older' };
    const stamp = typeof updatedAt === 'string' && updatedAt ? updatedAt : new Date().toISOString();
    this.merge(count, stamp, this.now());
    return this.maybeEmit();
  }

  async maybeEmit() {
    const now = this.now();
    const s = this.meta();
    if (s.known === null) return { ok: true, skipped: 'no-value' };
    // 开关检查必须在「同值跳过」之前：关闭实时时即使计数没变，也要断残留连接、清掉待发 Alarm。
    if (!this.enabled()) {
      this.closeAll('live disabled');
      await this.clearAlarm();
      // 把已知值标记为「需要重新对齐」：重新开启后的首个连接必须回源 D1，
      // 不能把关闭前（可能已落后）的缓存值当成首帧发出去。
      this.ctx.storage.sql.exec('UPDATE meta SET sync_at = 0 WHERE id = 1');
      return { ok: true, skipped: 'disabled', count: s.known };
    }
    if (s.known === s.emitted) return { ok: true, skipped: 'same', count: s.known };
    if (now >= s.nextAt) {
      this.emit(now);
      return { ok: true, sent: true, count: this.meta().emitted };
    }
    // 落在节流窗口内：留一个一次性 Alarm 补发最后一批，不靠常驻定时器。
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(s.nextAt);
    return { ok: true, queued: true, count: s.known };
  }

  // 发送前重新读一次，保证发出的一定是当前权威值；发出的值记为 emitted。
  emit(now = this.now()) {
    const s = this.meta();
    if (s.known === null) return null;
    const message = JSON.stringify({
      type: 'count',
      count: s.known,
      updatedAt: s.updated || new Date(now).toISOString(),
    });
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
        delivered++;
      } catch {
        try {
          ws.close(CLOSE_POLICY, 'send failed');
        } catch {}
      }
    }
    this.ctx.storage.sql.exec(
      'UPDATE meta SET emitted = ?1, pending = 0, broadcast_at = ?2, next_at = ?3 WHERE id = 1 AND count = ?1',
      s.known,
      now,
      now + THROTTLE
    );
    return delivered;
  }

  async alarm() {
    const s = this.meta();
    if (!this.enabled()) return this.clearAlarm();
    if (!s.pending || s.known === null || s.known === s.emitted) return this.clearAlarm();
    const now = this.now();
    if (now < s.nextAt) {
      await this.ctx.storage.setAlarm(s.nextAt);
      return undefined;
    }
    this.emit(now);
    return undefined;
  }

  async clearAlarm() {
    try {
      if ((await this.ctx.storage.getAlarm()) !== null) await this.ctx.storage.deleteAlarm();
    } catch {}
  }

  // 供 /count.json 在 D1 读取异常时兜底，不承担权威值。
  async snapshot() {
    const count = await this.align(false);
    const s = this.meta();
    return { count, updatedAt: s.updated };
  }

  closeAll(reason) {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_POLICY, reason);
      } catch {}
    }
  }

  // 握手约定：路径 /live、GET、WebSocket、内部门闩 + 精确 Origin；实时关闭或过载时明确拒绝。
  async upgrade(request) {
    if (request.headers.get('x-ew-live') !== '1') return { error: 'forbidden', status: 403 };
    if (request.method !== 'GET') return { error: 'method', status: 405 };
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket')
      return { error: 'upgrade required', status: 426 };
    if (new URL(request.url).pathname !== '/live') return { error: 'path', status: 404 };
    const origin = request.headers.get('x-ew-origin');
    if (!origin || !this.origins().includes(origin)) return { error: 'origin', status: 403 };
    if (!this.enabled()) {
      this.closeAll('live disabled');
      return { error: 'live disabled', status: 503, retry: 60 };
    }
    if (this.ctx.getWebSockets().length >= this.maxLive())
      return { error: 'live full', status: 503, retry: 30 };

    // 这是本轮唤醒后的第一个连接：强制回源 D1，冷启动/休眠恢复/重新部署都不拿旧值糊弄人。
    const warm = this.ctx.getWebSockets().length > 0;
    const count = await this.align(!warm);
    if (count === null) return { error: 'sync unavailable', status: 503, retry: 30 };
    return { count, updatedAt: this.meta().updated };
  }

  onMessage(ws) {
    try {
      ws.close(CLOSE_POLICY, 'no client messages');
    } catch {}
  }

  onClose(ws, code, reason) {
    try {
      ws.close(code === 1005 || code === 1006 ? CLOSE_NORMAL : code, reason);
    } catch {}
  }

  onError(ws) {
    try {
      ws.close(CLOSE_NORMAL, 'error');
    } catch {}
  }
}

export const LIVE_THROTTLE_MS = THROTTLE;
