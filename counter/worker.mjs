// EstroWatch CN counter worker (v2 protocol + realtime reads).
// POST /wishes    {id:"v2.<utcHour>.<uuid4>", amount:1..100} -> {count}
// GET  /live      WebSocket upgrade -> {type:"count",count,updatedAt} pushes
// GET  /count.json legacy snapshot (edge cached), NOT polled by the live page
// GET  /wishes    maintenance / diagnostics only
export { WishBroadcaster } from './broadcaster.mjs';

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;
const CACHE_TTL = 15;
const MAX_BODY = 1024;
const HOUR = 3600000;

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
const int = (v, def) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : def);
const originsOf = (env) =>
  String(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

function cors(env, request, extra = {}) {
  const origin = request.headers.get('Origin');
  const allow = originsOf(env);
  const headers = { Vary: 'Origin', ...extra };
  if (origin && allow.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function parseBatch(body, nowHour, legacy) {
  if (!body || typeof body !== 'object') return { error: 'invalid' };
  const id = body.id,
    amount = body.amount;
  if (typeof id !== 'string' || id.length > 80 || !Number.isInteger(amount) || amount < 1 || amount > 100)
    return { error: 'invalid' };
  // 切换窗口：旧版页面发送裸 UUIDv4，无小时桶，按服务端当前小时记录，切换完成后停用。
  if (legacy && UUID.test(id) && id.length === 36) return { id, amount, hour: nowHour, legacy: true };
  const parts = id.split('.');
  if (parts.length !== 3 || parts[0] !== 'v2') return { error: 'invalid' };
  const hour = Number(parts[1]);
  if (!Number.isSafeInteger(hour) || hour <= 0) return { error: 'invalid' };
  if (!UUID.test(parts[2]) || parts[2].length !== 36) return { error: 'invalid' };
  // 允许 1 小时时钟超前与 3 小时迟到提交，其余按过期或伪造拒绝。
  if (hour > nowHour + 1 || nowHour - hour > 3) return { error: 'stale' };
  return { id, amount, hour };
}

async function readBody(request, limit = MAX_BODY) {
  const reader = request.body?.getReader();
  if (!reader) return { error: 'body' };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0,
    raw = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) {
        await reader.cancel();
        return { error: 'size' };
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } catch {
    return { error: 'encoding' };
  }
  return { raw };
}

async function limited(binding, key) {
  if (!binding || typeof binding.limit !== 'function') return null;
  try {
    return (await binding.limit({ key })).success;
  } catch {
    return null;
  }
}

// 广播是尽力而为：D1 已提交就是成功，广播失败只影响实时性，由后续写入或 cron 修复。
function broadcaster(env) {
  try {
    return env.BROADCAST ? env.BROADCAST.get(env.BROADCAST.idFromName('global')) : null;
  } catch {
    return null;
  }
}

async function publish(env, count, updatedAt) {
  const stub = broadcaster(env);
  if (!stub || !Number.isSafeInteger(count)) return false;
  try {
    await stub.publish(count, updatedAt || new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

async function readCount(env) {
  const row = await env.DB.prepare('SELECT count FROM total WHERE id=1').first();
  return row && Number.isSafeInteger(row.count) ? row.count : null;
}

// The client IP is only ever used as an in-memory rate-limit key (60s window). It is never
// stored in D1, never written to logs, and never returned to the client.
async function writeWish(request, env, ctx, now) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  const allowed = await limited(env.RL_POST, key);
  if (allowed === null) return json({ error: 'rate limit unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
  if (!allowed) return json({ error: 'rate limit' }, 429, cors(env, request, { 'Retry-After': '60' }));

  let parsed;
  try {
    parsed = await readBody(request);
  } catch {
    return json({ error: 'body' }, 400, cors(env, request));
  }
  if (parsed.error) return json({ error: parsed.error }, parsed.error === 'size' ? 413 : 400, cors(env, request));
  let body;
  try {
    body = JSON.parse(parsed.raw);
  } catch {
    return json({ error: 'json' }, 400, cors(env, request));
  }
  const nowHour = Math.floor(now / HOUR);
  const batch = parseBatch(body, nowHour, String(env.LEGACY_IDS || 'false') === 'true');
  if (batch.error) return json({ error: batch.error }, batch.error === 'stale' ? 410 : 400, cors(env, request));

  // 写入关闭时仍要确认「已经接受过的批次」，否则客户端会永远卡在 inFlight。
  if (String(env.WRITE_ENABLED || 'true') === 'false') {
    let row = null;
    try {
      row = await env.DB.prepare(
        'SELECT (SELECT amount FROM batches WHERE id=?1) AS amt, (SELECT count FROM total WHERE id=1) AS count'
      )
        .bind(batch.id)
        .first();
    } catch {
      return json({ error: 'unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
    }
    if (row && Number.isSafeInteger(row.amt)) {
      if (row.amt !== batch.amount) return json({ error: 'conflict' }, 409, cors(env, request));
      ctx.waitUntil(publish(env, row.count));
      return json({ count: row.count }, 200, cors(env, request));
    }
    return json({ error: 'write disabled' }, 503, cors(env, request, { 'Retry-After': '60' }));
  }

  const day = new Date(now).toISOString().slice(0, 10);
  const budgetWishes = int(env.DAILY_WISHES, 100000);
  const budgetBatches = int(env.DAILY_BATCHES, 5000);
  const insert = env.DB.prepare(
    `INSERT INTO batches (id, amount, hour, created, day)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM batches WHERE id = ?1)
       AND COALESCE((SELECT wishes FROM daily_budget WHERE day = ?5), 0) + ?2 <= ?6
       AND COALESCE((SELECT batches FROM daily_budget WHERE day = ?5), 0) + 1 <= ?7
     ON CONFLICT(id) DO NOTHING`
  ).bind(batch.id, batch.amount, batch.hour, now, day, budgetWishes, budgetBatches);
  const select = env.DB.prepare(
    'SELECT (SELECT amount FROM batches WHERE id=?1) AS amt, (SELECT count FROM total WHERE id=1) AS count'
  ).bind(batch.id);

  let inserted, row;
  try {
    const out = await env.DB.batch([insert, select]);
    inserted = out?.[0]?.meta?.changes === 1;
    row = out?.[1]?.results?.[0];
  } catch {
    return json({ error: 'unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
  }

  if (!inserted) {
    if (row && Number.isSafeInteger(row.amt)) {
      if (row.amt === batch.amount) {
        // 幂等重放：顺手补偿一次可能丢失的广播。
        ctx.waitUntil(publish(env, row.count));
        return json({ count: row.count }, 200, cors(env, request));
      }
      return json({ error: 'conflict' }, 409, cors(env, request));
    }
    return json({ error: 'budget' }, 429, cors(env, request, { 'Retry-After': '300' }));
  }
  if (!row || !Number.isSafeInteger(row.count))
    return json({ error: 'unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
  ctx.waitUntil(publish(env, row.count));
  return json({ count: row.count }, 200, cors(env, request));
}

async function liveConnect(request, env) {
  if (String(env.LIVE_ENABLED || 'true') === 'false')
    return json({ error: 'live disabled' }, 503, { Vary: 'Origin', 'Retry-After': '60' });
  if (request.method !== 'GET')
    return json({ error: 'method' }, 405, { Vary: 'Origin', Allow: 'GET, OPTIONS' });
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket')
    return json({ error: 'upgrade required' }, 426, { Vary: 'Origin' });
  const origin = request.headers.get('Origin');
  if (!origin || !originsOf(env).includes(origin)) return json({ error: 'origin' }, 403, { Vary: 'Origin' });

  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  const ok = await limited(env.RL_CONNECT, key);
  if (ok === null) return json({ error: 'rate limit unavailable' }, 503, { Vary: 'Origin', 'Retry-After': '30' });
  if (!ok) return json({ error: 'rate limit' }, 429, { Vary: 'Origin', 'Retry-After': '60' });

  const stub = broadcaster(env);
  if (!stub) return json({ error: 'live unavailable' }, 503, { Vary: 'Origin', 'Retry-After': '60' });

  // 必须保留原始握手头（Sec-WebSocket-Key/Version/Connection 等），否则 101 无法完成。
  const headers = new Headers(request.headers);
  headers.set('x-ew-live', '1');
  headers.set('x-ew-origin', origin);
  const forwarded = new Request('https://broadcaster.internal/live', { method: 'GET', headers });
  try {
    return await stub.fetch(forwarded);
  } catch {
    return json({ error: 'live unavailable' }, 503, { Vary: 'Origin', 'Retry-After': '30' });
  }
}

async function countJson(request, env, ctx) {
  const origin = request.headers.get('Origin');
  const allow = originsOf(env);
  if (origin && !allow.includes(origin)) return json({ error: 'origin' }, 403, { Vary: 'Origin' });
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';

  // 缓存键显式带上来源：边缘缓存不按 Vary 分变体，避免把 A 来源的 ACAO 发给 B 来源。
  const cacheKey = new Request(new URL(request.url).origin + '/count.json?o=' + encodeURIComponent(origin || '-'), {
    method: 'GET',
  });
  let hit = null;
  try {
    hit = await caches.default.match(cacheKey);
  } catch {}
  // 边缘缓存命中不产生 D1 读取，先给缓存再算限流，省额度也少打扰正常读者。
  if (hit) return hit;

  const ok = await limited(env.RL_GET, key);
  if (ok === false) return json({ error: 'rate limit' }, 429, { Vary: 'Origin', 'Retry-After': '60' });
  // 缓存未命中且限流绑定不可用：不查 D1，直接失败关闭，避免绕过限流消耗数据库。
  if (ok === null) return json({ error: 'rate limit unavailable' }, 503, { Vary: 'Origin', 'Retry-After': '30' });

  let count = null;
  try {
    count = await readCount(env);
  } catch {}
  if (count === null) {
    const snap = await (async () => {
      const stub = broadcaster(env);
      if (!stub) return null;
      try {
        return await stub.snapshot();
      } catch {
        return null;
      }
    })();
    if (snap && Number.isSafeInteger(snap.count)) count = snap.count;
  }
  if (count === null) return json({ error: 'unavailable' }, 503, { Vary: 'Origin', 'Retry-After': '30' });

  const res = new Response(JSON.stringify({ count, updatedAt: new Date().toISOString() }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${CACHE_TTL}`,
      Vary: 'Origin',
      ...(origin && allow.includes(origin) ? { 'Access-Control-Allow-Origin': origin } : {}),
      'X-Content-Type-Options': 'nosniff',
    },
  });
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()).catch(() => {}));
  return res;
}

async function cleanup(env) {
  const cutoff = Date.now() - 7 * 24 * HOUR;
  try {
    await env.DB.prepare('DELETE FROM batches WHERE id IN (SELECT id FROM batches WHERE created < ?1 LIMIT 2000)')
      .bind(cutoff)
      .run();
    await env.DB.prepare('DELETE FROM daily_budget WHERE day < ?1').bind(new Date(cutoff).toISOString().slice(0, 10)).run();
  } catch {}
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allow = originsOf(env);
    const method = request.method;

    if (method === 'OPTIONS') {
      const pre = cors(env, request, {
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
      });
      if (!origin || !allow.includes(origin)) return new Response(null, { status: 403, headers: pre });
      return new Response(null, { status: 204, headers: pre });
    }

    if (url.pathname === '/live') return liveConnect(request, env);

    if (url.pathname === '/wishes') {
      if (origin && !allow.includes(origin)) return json({ error: 'origin' }, 403, { Vary: 'Origin' });
      if (method === 'POST') return writeWish(request, env, ctx, Date.now());
      if (method !== 'GET' && method !== 'HEAD')
        return json({ error: 'method' }, 405, cors(env, request, { Allow: 'GET, HEAD, POST, OPTIONS' }));
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      const ok = await limited(env.RL_GET, key);
      if (ok === null) return json({ error: 'rate limit unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
      if (ok === false) return json({ error: 'rate limit' }, 429, cors(env, request, { 'Retry-After': '60' }));
      try {
        const count = await readCount(env);
        if (count === null) throw Error();
        const res = json({ count }, 200, cors(env, request));
        return method === 'HEAD' ? new Response(null, { status: 200, headers: res.headers }) : res;
      } catch {
        return json({ error: 'unavailable' }, 503, cors(env, request, { 'Retry-After': '30' }));
      }
    }

    if (url.pathname === '/count.json') {
      if (method !== 'GET' && method !== 'HEAD')
        return json({ error: 'method' }, 405, { Vary: 'Origin', Allow: 'GET, HEAD, OPTIONS' });
      const res = await countJson(request, env, ctx);
      return method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res;
    }

    return json({ error: 'not found' }, 404, { Vary: 'Origin' });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        // 低频最终一致性：写入路径已经即时广播，这里只补发漏掉的尾批。
        try {
          const count = await readCount(env);
          if (count !== null) await publish(env, count);
        } catch {}
        if (event.cron === '10 0 * * *') await cleanup(env);
      })()
    );
  },
};
