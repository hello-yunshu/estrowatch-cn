// Deterministic state-machine regressions for the inline production template.
// No DOM framework, network, or production endpoint is used. The test extracts
// the real inline script and stops before the theme/view bootstrap touches the
// rest of the page; gesture and read-transport declarations remain executable.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as waitForImmediate } from 'node:timers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = fs.readFileSync(process.env.EW_TEMPLATE || path.join(ROOT, 'site/index.template.html'), 'utf8');
const inline = [...TEMPLATE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  .find((s) => s.includes('const PREVIEW = false;'));
if (!inline) throw new Error('production inline script not found');

const flushMicrotasks = () => new Promise((resolve) => waitForImmediate(resolve));

function makeButton() {
  const classes = new Set();
  const num = { getAnimations: () => [], animate() {} };
  const orb = { getAnimations: () => [], querySelector: () => null, append() {} };
  return {
    isConnected: true,
    title: '',
    setAttribute() {},
    offsetLeft: 20,
    offsetTop: 30,
    offsetWidth: 200,
    offsetHeight: 56,
    getBoundingClientRect() { return { left: 20, right: 220, top: 30, bottom: 86, width: 200, height: 56 }; },
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    getAnimations: () => [],
    animate() {},
    dataset: {},
    querySelector: (s) => s === '.wishcount' ? num : s === '.wishorb' ? orb : null,
    querySelectorAll: () => [],
    append() {},
    remove() {},
    setPointerCapture() {},
    releasePointerCapture() {},
  };
}

async function harness(options = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const timerCalls = [];
  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), delay: Math.max(0, Number(delay) || 0), fn, interval: false });
    return id;
  };
  const setIntervalFn = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(1, Number(delay) || 0), delay: Math.max(1, Number(delay) || 0), fn, interval: true });
    return id;
  };
  const clearTimer = (id) => timers.delete(id);
  async function advance(ms) {
    const end = now + ms;
    let steps = 0;
    while (true) {
      let earliest = null;
      for (const [id, t] of timers) if (t.at <= end && (!earliest || t.at < earliest.t.at)) earliest = { id, t };
      if (!earliest) break;
      if (++steps > 20000) throw new Error('timer loop limit');
      const { id, t } = earliest;
      now = t.at;
      if (t.interval) t.at += t.delay;
      else timers.delete(id);
      t.fn();
      await flushMicrotasks();
    }
    now = end;
    await flushMicrotasks();
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const document = {
    hidden: false,
    visibilityState: 'visible',
    getElementById: () => root,
    createElement: () => ({ setAttribute() {}, style: { setProperty() {} }, remove() {} }),
    addEventListener: (type, fn) => { (docListeners.get(type) || docListeners.set(type, []).get(type)).push(fn); },
  };
  const window = {
    addEventListener: (type, fn) => { (winListeners.get(type) || winListeners.set(type, []).get(type)).push(fn); },
  };
  const media = { matches: Boolean(options.reducedMotion), addEventListener() {} };
  const votes = [];
  const vibrate = (ms) => {
    votes.push({ ms, at: now });
    if (options.vibrate) return options.vibrate(ms, votes.length);
    return true;
  };
  const sockets = [];
  class WebSocketFake {
    constructor(url) {
      this.url = url; this.closed = false; sockets.push(this);
      queueMicrotask(() => { if (!this.closed && this.onopen) this.onopen({}); });
    }
    close() { this.closed = true; }
  }
  const channels = [];
  class BroadcastChannelFake {
    constructor(name) { this.name = name; this.sent = []; channels.push(this); }
    postMessage(data) { this.sent.push(data); }
  }
  const locks = options.locks;
  const navigator = {
    onLine: options.onLine ?? true,
    maxTouchPoints: 0,
    userAgent: '',
    vibrate,
    locks,
  };
  // The production activity listener is registered during bootstrap, which
  // this harness intentionally skips. Expose a way to simulate a real wake.
  if (options.awake !== false) navigator.onLine = true;
  const root = { className: '', innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  // The production fetch uses AbortSignal.timeout for POST retries.
  AbortSignal.timeout = () => new AbortController().signal;
  const memory = options.sharedStorage || new Map(Object.entries(options.storage || {}));
  const storage = options.storageThrows ? {
    getItem() { throw new Error('storage blocked'); },
    setItem() { throw new Error('storage blocked'); },
    removeItem() { throw new Error('storage blocked'); },
    key() { throw new Error('storage blocked'); },
    get length() { throw new Error('storage blocked'); },
  } : {
    getItem: (k) => memory.has(k) ? memory.get(k) : null,
    setItem: (k, v) => { memory.set(k, String(v)); },
    removeItem: (k) => { memory.delete(k); },
    key: (i) => [...memory.keys()][i] ?? null,
    get length() { return memory.size; },
  };
  const fetchCalls = [];
  const fetchImpl = options.fetch || (async (url, init) => {
    if (String(url).endsWith('/wishes')) {
      const body = JSON.parse(init?.body || '{}');
      return { ok: true, json: async () => ({ count: 1000 }) };
    }
    return { ok: true, json: async () => ({ count: 4242 }) };
  });

  let source = inline;
  // Keep DATA declarations valid but point transport at non-production hosts.
  source = source.replace(/\/\* DATA_START \*\/[\s\S]*?\/\* DATA_END \*\//,
    '/* DATA_START */\nconst rawProducts=[];const rawEvents=[];const monitor={counterUrl:"https://api.test/wishes",snapshotUrl:"https://count.test/count.json",wishSnapshot:' + JSON.stringify(options.pageSnapshot ? { version: 1, ...options.pageSnapshot } : null) + ',wsUrl:"' + (options.noWs ? '' : 'wss://api.test/live') + '"};\n/* DATA_END */');
  const bootstrapAt = source.indexOf('\nfunction render(){');
  if (bootstrapAt < 0) throw new Error('view boundary not found');
  source = source.slice(0, bootstrapAt) + '\n';
  source += `\n;const realApplySnapshot=applySnapshot,realUpdateWish=updateWish;const paintCalls=[];globalThis.__api={
    get unsent(){return unsent},set unsent(v){unsent=v},
    get confirmed(){return confirmed},set confirmed(v){confirmed=v},
    get displaySeed(){return displaySeed},set displaySeed(v){displaySeed=v},
    get currentWish(){return currentWish()},
    get recoveredInFlight(){return recoveredInFlight},set recoveredInFlight(v){recoveredInFlight=v},
    get authorityUnconfirmed(){return authorityUnconfirmed},
    get hasDisplayValue(){return hasDisplayValue},
    set authorityCacheSuppressed(v){authorityCacheSuppressed=v},
    get storedAuthority(){return null},
    acceptSnapshot,applySnapshot,updateWish,persistAuthority,readAuthorityCache,paintNumber,onNumberFlowReady,
    restoreSnapshot:()=>{applySnapshot=realApplySnapshot},
    settleAckForTest:(n,ownAmount=0)=>{displayHold=null;confirmed=n;displaySeed=n;sessionAuthority=n;authorityUnconfirmed=false;if(ownAmount)lastAcknowledgedOwn=ownAmount;updateWish(false);},
    restoreAnimation:()=>{updateWish=realUpdateWish;paintNumber=(el,value,animate=false)=>{paintCalls.push({value,animate});};},
    get paintCalls(){return paintCalls},
    get settledOwn(){return typeof settledOwn==='undefined'?null:settledOwn},
    get authorityObservedAt(){return authorityObservedAt},
    set lastHit(v){lastHit=v},get lastHit(){return lastHit},
    shareAuthority,acceptRemote,
    get inFlight(){return inFlight},set inFlight(v){inFlight=v},
    get wishBusy(){return wishBusy},set wishBusy(v){wishBusy=v},
    get paused(){return paused},set paused(v){paused=v},
    get cycleClicks(){return cycleClicks},
    get activePointer(){return activePointer},
    get gesture(){return gesture},
    get liveTries(){return liveTries},set liveTries(v){liveTries=v},
    debugLive:()=>({tries:liveTries,blocked:liveBlocked,retryAt:liveRetryAt,now:performance.now(),timer:liveTimer,ws:!!liveWs,degraded}),
    get liveBlocked(){return typeof liveBlocked==='undefined'?null:liveBlocked},
    get liveRetryAt(){return typeof liveRetryAt==='undefined'?0:liveRetryAt},
    get degraded(){return degraded},
    get degradeUsed(){return degradeUsed},set degradeUsed(v){degradeUsed=v},
    get degradeEpoch(){return degradeGeneration},
    get liveEpoch(){return liveEpoch},
    get liveWs(){return liveWs},set liveWs(v){liveWs=v},
    openSocket:()=>{if(liveWs){liveOpen=true;liveWs.onopen?.();}},
    get liveOpen(){return liveOpen},set liveOpen(v){liveOpen=v},
    get liveStable(){return liveStable},
    get connectAt(){return connectAt},set connectAt(v){connectAt=v},
    get liveTimer(){return liveTimer},set liveTimer(v){liveTimer=v},
    get degradeTimer(){return degradeTimer},
    get degradeCtl(){return degradeCtl},
    get lastAuthority(){return lastAuthority},set lastAuthority(v){lastAuthority=v},
    get liveLeader(){return liveLeader},set liveLeader(v){liveLeader=v},
    get lockCtl(){return lockCtl},
    get remotePending(){return remotePending},
    get BC(){return BC},
    get lastActivity(){return lastActivity},set lastActivity(v){lastActivity=v},
    wake:()=>{const now=performance.now(),was=now-lastActivity>=SLEEP_MS;if(was||(liveBlocked&&now>=liveRetryAt))resetLiveBudget();lastActivity=now;armSleep();},
    armSleep:()=>{},
    get generation(){return generation},
    get now(){return performance.now()},
    diagnostics:()=>({want:wantLive(),can:canRead(),awake:awake(),wsUrl,snapshotUrl,idle:idleFor(),hidden:document.hidden,online:navigator.onLine,liveWs,liveTimer}),
    wirePress,bindWish,flushWish,connectLive,scheduleLive,startDegrade,pollOnce,closeLive,
    stopDegrade,markStable,wantConnection,wakeLive,flushHaptic,nativeTap,mountNativeSwitch,
    get nativeInput(){return nativeInput},get nativeRO(){return nativeRO},get nativeHaptic(){return nativeHaptic},set nativeHaptic(v){nativeHaptic=v},
    resetBudget:()=>{if(typeof resetLiveBudget==='function')resetLiveBudget()},
    stubWish(){
      updateWish=()=>{};paintWish=()=>{};settleNumber=()=>{};scheduleSend=()=>{};
      persistWish=()=>{};wishEgg=()=>{};wakeWish=()=>{};applySnapshot=()=>{};markActivity=()=>{};armSleep=()=>{};
    },
  };`;
  const context = vm.createContext({
    console, document, window, navigator, location: { search: options.native ? '?haptic=native' : '?haptic=button', pathname: '/' },
    matchMedia: () => media, setTimeout: setTimeoutFn, clearTimeout: clearTimer,
    setInterval: setIntervalFn, clearInterval: clearTimer,
    performance: { now: () => now }, Date, Promise, JSON, Math, Number, String, Boolean, Array, Object, Set, Map,
    AbortController, AbortSignal, WebSocket: WebSocketFake,
    fetch: (...args) => { fetchCalls.push({ url: args[0], init: args[1] }); return fetchImpl(...args); },
    BroadcastChannel: options.noBC ? undefined : BroadcastChannelFake,
    sessionStorage: storage, localStorage: storage, customElements: { get: () => undefined },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
  });
  vm.runInContext(source, context, { filename: 'site/index.template.html' });
  const api = context.__api;
  const button = makeButton();
  const rootQuery = root.querySelector;
  root.querySelector = (selector) => selector === '#wish' ? button : rootQuery(selector);
  api.stubWish();
  api.bindWish(button);

  return {
    api, button, advance, timers, timerCalls, sockets, channels, fetchCalls, votes, document, window,
    now: () => now,
    storedAuthority: () => storage.getItem('ew-wish-authority-v1'),
    storage,
    emitDocument(type) { for (const fn of docListeners.get(type) || []) fn({}); },
    emitWindow(type) { for (const fn of winListeners.get(type) || []) fn({}); },
    pointer(type, id = 1, extra = {}) {
      const event = { pointerId: id, button: 0, isPrimary: true, clientX: 100, clientY: 50, ...extra };
      const name = 'onpointer' + type;
      if (typeof button[name] === 'function') return button[name](event);
      if (type === 'cancel' && button.onpointercancel) return button.onpointercancel(event);
      throw new Error('missing button handler ' + name);
    },
    click(detail = 1) { return button.onclick({ detail, target: button }); },
  };
}

const hourBucket = Math.floor(Date.now() / 3600000);
const batch = { id: `v2.${hourBucket}.00000000-0000-4000-8000-000000000000`, amount: 3 };

test('Pages seed is the first display baseline without WS or NumberFlow', async () => {
  const h = await harness({ pageSnapshot: { version: 1, count: 12860, observedAt: new Date().toISOString() } });
  assert.equal(h.api.currentWish, 12860);
  assert.equal(h.api.confirmed, null);
  assert.equal(h.api.authorityUnconfirmed, true);
  assert.equal(h.sockets.length, 0, 'harness does not connect until wakeLive');
});

test('newer valid local authority wins; corrupt/future cache falls back to Pages', async () => {
  const page = { version: 1, count: 12860, observedAt: new Date(Date.now() - 3600000).toISOString() };
  const newer = { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 12891, observedAt: Date.now() - 1000 }) };
  const h = await harness({ pageSnapshot: page, storage: newer });
  assert.equal(h.api.currentWish, 12891);
  for (const bad of ['{bad', JSON.stringify({ version: 99, count: 99999, observedAt: Date.now() }), JSON.stringify({ version: 1, count: -1, observedAt: Date.now() }), JSON.stringify({ version: 1, count: 777, observedAt: Date.now() + 86400000 })]) {
    const x = await harness({ pageSnapshot: page, storage: { 'ew-wish-authority-v1': bad } });
    assert.equal(x.api.currentWish, 12860);
  }
});

test('recovered inFlight is not added to a seed that may already include it', async () => {
  const q = JSON.stringify({ unsent: 0, inFlight: batch, since: Date.now() });
  const h = await harness({ pageSnapshot: { count: 12860, observedAt: new Date().toISOString() }, storage: { 'ew-wish-queue-v3': q }, fetch: async (url, init = {}) => String(url).endsWith('/wishes') && init.method === 'POST' ? { ok: true, json: async () => ({ count: 12936 }) } : { ok: true, json: async () => ({ count: 12936 }) } });
  h.api.restoreSnapshot();
  assert.equal(h.api.recoveredInFlight, true);
  assert.equal(h.api.currentWish, 12860);
  h.api.acceptSnapshot(12936);
  assert.equal(h.api.confirmed, null, 'remote value waits for uncertain in-flight settlement');
  await h.api.flushWish();
  await flushMicrotasks();
  assert.equal(h.api.confirmed, 12936);
  assert.equal(h.api.currentWish, 12936, 'ACK replaces the uncertain baseline rather than adding 3');
  assert.equal(h.api.recoveredInFlight, false);
});

test('ACK below a valid cached authority cannot regress count or cache', async () => {
  const cache = { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 12936, observedAt: Date.now() - 1000 }) };
  const h = await harness({
    pageSnapshot: { count: 13000, observedAt: new Date().toISOString() },
    storage: cache,
    fetch: async (url, init = {}) => ({ ok: true, json: async () => ({ count: init.method === 'POST' ? 12900 : 12936 }) }),
  });
  h.api.restoreSnapshot();
  h.api.unsent = 1;
  await h.api.flushWish();
  for (let i = 0; i < 5; i++) await flushMicrotasks();
  assert.equal(h.api.confirmed, 12936);
  assert.equal(h.api.currentWish, 12936);
  assert.equal(JSON.parse(h.storedAuthority()).count, 12936);
});

test('newly started inFlight stays optimistic, then ACK settles once', async () => {
  const h = await harness({ pageSnapshot: { count: 100, observedAt: new Date().toISOString() } });
  h.api.restoreSnapshot();
  h.api.lastHit = h.api.now;
  h.api.unsent = 3;
  await h.api.flushWish();
  // flushWish moves all unsent into a new inFlight before awaiting ACK; the
  // default mock resolves immediately, so inspect the settled result and POST.
  assert.equal(h.api.currentWish, 103, 'own 3 clicks remain still during interaction protection');
  await h.advance(850);
  assert.equal(h.api.currentWish, 1000, 'remote ACK net increase settles after protection');
  assert.equal(h.fetchCalls.filter((c) => String(c.url).endsWith('/wishes')).length, 1);
});

test('authority cache contains only server counts and not pending increments', async () => {
  const h = await harness({ pageSnapshot: { count: 100, observedAt: new Date().toISOString() } });
  h.api.unsent = 5;
  h.api.persistAuthority(120);
  const cached = JSON.parse(h.storedAuthority());
  assert.equal(cached.count, 120);
  assert.equal(cached.unsent, undefined);
  assert.equal(cached.inFlight, undefined);
  h.api.persistAuthority(119);
  assert.equal(JSON.parse(h.storedAuthority()).count, 120, 'stale values never regress cache');
});

test('clearing authority cache suppresses immediate rewrite in this page', async () => {
  const h = await harness({ storage: { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 120, observedAt: Date.now() }) } });
  h.api.persistAuthority(130, true);
  assert.ok(h.storedAuthority());
  // The clear handler sets this guard in the full bootstrap.
  h.api.authorityCacheSuppressed = true;
  h.api.persistAuthority(131);
  assert.equal(JSON.parse(h.storedAuthority()).count, 130);
});

test('persistAuthority merges a newer cross-tab cache before writing', async () => {
  const h = await harness({ storage: { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 12936, observedAt: Date.now() - 60000 }) } });
  h.storage.setItem('ew-wish-authority-v1', JSON.stringify({ version: 1, count: 13000, observedAt: Date.now() - 30000 }));
  h.api.persistAuthority(12950, true);
  assert.equal(JSON.parse(h.storedAuthority()).count, 13000);
  assert.equal(h.api.lastAuthority, 13000);
  const oldObserved = Date.now() - 3600000;
  h.storage.setItem('ew-wish-authority-v1', JSON.stringify({ version: 1, count: 13000, observedAt: oldObserved }));
  await h.api.persistAuthority(13000, true);
  assert.equal(JSON.parse(h.storedAuthority()).observedAt, oldObserved, 'same-count write must preserve observation time');
  h.storage.setItem('ew-wish-authority-v1', JSON.stringify({ version: 1, count: 13001, observedAt: oldObserved }));
  h.api.persistAuthority(12950, true);
  assert.equal(JSON.parse(h.storedAuthority()).count, 13001);
  assert.equal(JSON.parse(h.storedAuthority()).observedAt, oldObserved, 'stale input must not rewrite observation time');
});

test('authority-clear message suppresses cache restoration in another tab', async () => {
  const h = await harness({ storage: { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 120, observedAt: Date.now() }) } });
  h.api.BC.onmessage({ data: { type: 'authority-clear' } });
  h.api.persistAuthority(131, true);
  assert.equal(h.storedAuthority(), null);
  assert.equal(h.api.lastAuthority, null);
});

test('high Pages seed is not immediately overwritten by a lower ACK; verified GET can correct it', async () => {
  let gets = 0, releaseGet;
  const getGate = new Promise(resolve => { releaseGet = resolve; });
  const h = await harness({
    pageSnapshot: { count: 1350, observedAt: new Date().toISOString() },
    storage: { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 1320, observedAt: Date.now() - 1000 }) },
    fetch: async (url, init = {}) => {
      if (String(url).endsWith('/wishes') && init.method === 'POST') return { ok: true, json: async () => ({ count: 1340 }) };
      if (String(url).endsWith('/wishes') && (!init.method || init.method === 'GET')) { gets++; await getGate; return { ok: true, json: async () => ({ count: 1340 }) }; }
      return { ok: true, json: async () => ({ count: 1340 }) };
    },
  });
  h.api.restoreSnapshot();
  h.api.unsent = 1;
  await h.api.flushWish();
  for (let i = 0; i < 5; i++) await flushMicrotasks();
  assert.equal(h.api.confirmed, null, 'lower ACK alone must not replace newer Pages seed before GET');
  assert.equal(h.api.currentWish, 1350);
  releaseGet();
  for (let i = 0; i < 5; i++) await flushMicrotasks();
  assert.equal(gets, 1, 'one explicit authoritative read resolves the conflict');
  assert.equal(h.api.confirmed, 1340);
  assert.equal(h.api.currentWish, 1340);
});

test('ACK own amount stays static; remote net increase animates once after protection', async () => {
  const h = await harness({
    pageSnapshot: { count: 1286, observedAt: new Date().toISOString() },
    fetch: async () => ({ ok: true, json: async () => ({ count: 1300 }) }),
  });
  h.api.restoreSnapshot();
  h.api.restoreAnimation();
  h.api.lastHit = 0;
  h.api.unsent = 5;
  await h.api.flushWish();
  await flushMicrotasks();
  assert.equal(h.api.currentWish, 1291);
  assert.equal(h.api.paintCalls.at(-1).animate, false);
  await h.advance(850);
  const final = h.api.paintCalls.filter(c => c.value === 1300);
  assert.equal(final.length >= 1, true);
  assert.equal(final.at(-1).animate, true);
  assert.equal(h.api.currentWish, 1300);
});

test('new clicks made while ACK is pending are not counted twice by display hold', async () => {
  let resolvePost;
  const h = await harness({
    pageSnapshot: { count: 1286, observedAt: new Date().toISOString() },
    fetch: () => new Promise(resolve => { resolvePost = resolve; }),
  });
  h.api.restoreSnapshot();
  h.api.lastHit = h.api.now;
  h.api.unsent = 5;
  const sending = h.api.flushWish();
  await flushMicrotasks();
  h.api.unsent = 2;
  assert.equal(h.api.currentWish, 1293);
  resolvePost({ ok: true, json: async () => ({ count: 1300 }) });
  await sending;
  assert.equal(h.api.currentWish, 1293, 'held base 1286 + two unsent clicks');
  await h.advance(850);
  assert.equal(h.api.currentWish, 1302, 'the two new unsent clicks remain optimistic while remote base converges to 1300');
});

test('recovered batch ACK does not preserve a second optimistic amount', async () => {
  const q = JSON.stringify({ unsent: 0, inFlight: batch, since: Date.now() });
  const h = await harness({
    pageSnapshot: { count: 12860, observedAt: new Date().toISOString() },
    storage: { 'ew-wish-queue-v3': q },
    fetch: async () => ({ ok: true, json: async () => ({ count: 12863 }) }),
  });
  h.api.restoreSnapshot();
  await h.api.flushWish();
  for (let i = 0; i < 4; i++) await flushMicrotasks();
  assert.equal(h.api.currentWish, 12863);
  assert.equal(h.api.confirmed, 12863);
});

test('ACK with only own accepted amount does not animate a remote change', async () => {
  const h = await harness({
    pageSnapshot: { count: 1286, observedAt: new Date().toISOString() },
    fetch: async () => ({ ok: true, json: async () => ({ count: 1291 }) }),
  });
  h.api.restoreSnapshot();
  h.api.restoreAnimation();
  h.api.lastHit = 0;
  h.api.unsent = 5;
  await h.api.flushWish();
  await flushMicrotasks();
  const before = h.api.paintCalls.length;
  await h.advance(850);
  assert.equal(h.api.currentWish, 1291);
  assert.equal(h.api.paintCalls.slice(before).some(c => c.animate === true), false);
});

test('unsupported Pages snapshot version is ignored', async () => {
  const h = await harness({ pageSnapshot: { version: 99, count: 12860, observedAt: new Date().toISOString() } });
  assert.equal(h.api.currentWish, null);
  assert.equal(h.api.hasDisplayValue, false);
});

test('stale transport cannot lower a newer display seed or rewrite its cache', async () => {
  const page = { count: 12860, observedAt: new Date().toISOString() };
  const cache = { 'ew-wish-authority-v1': JSON.stringify({ version: 1, count: 12891, observedAt: Date.now() }) };
  const h = await harness({ pageSnapshot: page, storage: cache });
  h.api.restoreSnapshot();
  h.api.acceptSnapshot(12860);
  assert.equal(h.api.confirmed, null);
  assert.equal(h.api.currentWish, 12891, 'remote below display seed is ignored until a valid higher authority arrives');
  assert.equal(JSON.parse(h.storedAuthority()).count, 12891);
  h.api.acceptSnapshot(12936);
  assert.equal(h.api.confirmed, 12936);
  await h.api.persistAuthority(12936, true);
  assert.equal(JSON.parse(h.storedAuthority()).count, 12936);
});

test('storage exceptions still allow Pages seed and authority updates', async () => {
  const h = await harness({
    storageThrows: true,
    pageSnapshot: { count: 12860, observedAt: new Date().toISOString() },
  });
  assert.equal(h.api.currentWish, 12860);
  assert.doesNotThrow(() => h.api.persistAuthority(12936, true));
  assert.equal(h.api.lastAuthority, 12936);
});

test('terminal rejection removes only optimistic increment and keeps authoritative seed', async () => {
  const h = await harness({
    pageSnapshot: { count: 100, observedAt: new Date().toISOString() },
    fetch: async () => ({ ok: false, status: 410, headers: { get: () => null } }),
  });
  h.api.restoreSnapshot();
  h.api.unsent = 5;
  assert.equal(h.api.currentWish, 105);
  await h.api.flushWish();
  await flushMicrotasks();
  assert.equal(h.api.inFlight, null);
  assert.equal(h.api.currentWish, 100);
  assert.equal(h.api.confirmed, null);
});

test('buffered remote value cannot regress an ACK that settled first', async () => {
  let resolvePost;
  const h = await harness({
    pageSnapshot: { count: 100, observedAt: new Date().toISOString() },
    fetch: (url) => String(url).endsWith('/wishes')
      ? new Promise((resolve) => { resolvePost = resolve; })
      : Promise.resolve({ ok: true, json: async () => ({ count: 120 }) }),
  });
  h.api.restoreSnapshot();
  h.api.unsent = 1;
  const sending = h.api.flushWish();
  await flushMicrotasks();
  h.api.acceptSnapshot(110);
  assert.equal(h.api.remotePending, null);
  resolvePost({ ok: true, json: async () => ({ count: 130 }) });
  await sending;
  assert.equal(h.api.confirmed, 130);
  h.api.acceptSnapshot(120);
  assert.equal(h.api.confirmed, 130);
  assert.equal(h.api.currentWish, 130);
});

test('long press counts at t=0/400/525 and release never adds another hit', async () => {
  const h = await harness();
  h.pointer('down');
  assert.equal(h.api.unsent, 1);
  await h.advance(399);
  assert.equal(h.api.unsent, 1);
  await h.advance(1);
  assert.equal(h.api.unsent, 2);
  await h.advance(124);
  assert.equal(h.api.unsent, 2);
  await h.advance(1);
  assert.equal(h.api.unsent, 3);
  await h.advance(1000);
  const beforeUp = h.api.unsent;
  assert.ok(beforeUp > 5);
  h.pointer('up');
  await h.advance(1000);
  assert.equal(h.api.unsent, beforeUp);
  h.click(1); // compatibility click belonging to the same press
  assert.equal(h.api.unsent, beforeUp);
});

test('animated button rectangle cannot turn a stationary edge touch into slide-out cancellation', async () => {
  const h = await harness();
  // The old implementation asked the animated visible button for its rect on
  // every pointermove. Simulate that rect shrinking after the press animation.
  h.button.getBoundingClientRect = () => ({ left: 150, right: 160, top: 40, bottom: 48, width: 10, height: 8 });
  h.pointer('down', 1, { clientX: 100, clientY: 50 });
  h.pointer('move', 1, { clientX: 100, clientY: 50 });
  await h.advance(450);
  assert.equal(h.api.activePointer, 1, 'stable layout hit box should keep the press alive');
  assert.ok(h.api.unsent >= 2);
  h.pointer('move', 1, { clientX: 500, clientY: 500 });
  assert.equal(h.api.activePointer, null, 'a real departure still cancels');
  const afterCancel = h.api.unsent;
  await h.advance(500);
  assert.equal(h.api.unsent, afterCancel);
});

test('secondary pointer and its cancel/move/up cannot end the primary gesture', async () => {
  const h = await harness();
  h.pointer('down', 1);
  h.pointer('down', 2, { isPrimary: false });
  h.pointer('cancel', 2);
  h.pointer('move', 1, { clientX: 100, clientY: 50 });
  assert.equal(h.api.activePointer, 1);
  h.pointer('up', 2);
  assert.equal(h.api.activePointer, 1);
  h.pointer('cancel', 1);
  assert.equal(h.api.activePointer, null);
});

test('keyboard/AT activation remains independent immediately after a pointer gesture', async () => {
  const h = await harness();
  h.pointer('down');
  h.pointer('up');
  const before = h.api.unsent;
  h.click(0);
  assert.equal(h.api.unsent, before + 1, 'detail=0 keyboard/AT click must not be swallowed by pointer docking');
  h.click(1); // independent click after the AT activation
  assert.equal(h.api.unsent, before + 2);
  h.click(0); // another independent AT activation must still count
  assert.equal(h.api.unsent, before + 3);
});

test('late change after a cancelled long press never adds, even beyond 1500ms', async () => {
  const h = await harness();
  h.pointer('down');
  await h.advance(1800);
  h.pointer('cancel');
  const afterCancel = h.api.unsent;
  await h.advance(5000);
  h.api.nativeTap('change', { type: 'change' });
  h.click(1);
  assert.equal(h.api.unsent, afterCancel);
  h.click(0);
  assert.equal(h.api.unsent, afterCancel + 1, 'AT must remain usable after cancellation');
});

test('long press vibrates only on initial down and normal release, never on repeats', async () => {
  const h = await harness();
  h.pointer('down');
  assert.deepEqual(h.votes.map(v => v.ms), [8]);
  await h.advance(5000);
  const beforeUp = h.api.unsent;
  assert.ok(beforeUp >= 30, 'long-press counting itself remains unchanged');
  assert.deepEqual(h.votes.map(v => v.ms), [8], 'repeat hits and full-circle milestones stay silent');
  h.pointer('up');
  assert.deepEqual(h.votes.map(v => v.ms), [8, 8]);
  await h.advance(1000);
  assert.equal(h.votes.length, 2);
});

test('a short tap has only its initial down vibration and no long-press release pulse', async () => {
  const h = await harness();
  h.pointer('down');
  h.pointer('up');
  assert.deepEqual(h.votes.map(v => v.ms), [8]);
});

test('long-press release pulse still happens after a successful initial vibration', async () => {
  const h = await harness();
  h.pointer('down');
  await h.advance(400);
  h.pointer('up');
  assert.equal(h.votes.length, 2);
  assert.deepEqual(h.votes.map(v => v.ms), [8, 8]);
});

test('failed initial vibration does not queue repeat pulses; normal release gets one attempt', async () => {
  let call = 0;
  const h = await harness({ vibrate: () => ++call > 1 });
  h.pointer('down'); // failure reserves one compensation
  await h.advance(5000); // repeats never call vibrate or clear/queue extra compensation
  h.pointer('up');
  assert.equal(h.votes.length, 2);
  assert.deepEqual(h.votes.map((v) => v.ms), [8, 8]);
});

test('failed long press gets one normal-release pulse; cancellation gets none', async () => {
  const normal = await harness({ vibrate: () => false });
  normal.pointer('down');
  await normal.advance(450);
  normal.pointer('up');
  assert.deepEqual(normal.votes.map(v => v.ms), [8, 8]);
  const calls = normal.votes.length;
  await normal.advance(300);
  assert.equal(normal.votes.length, calls);

  const cancelled = await harness({ vibrate: () => false });
  cancelled.pointer('down');
  await cancelled.advance(450);
  cancelled.pointer('cancel');
  assert.equal(cancelled.votes.length, 1, 'cancel must not add a release pulse');
});

test('reduced motion and native switch modes never emit the long-press release vibration', async () => {
  const reduced = await harness({ reducedMotion: true });
  reduced.pointer('down');
  await reduced.advance(400);
  reduced.pointer('up');
  assert.equal(reduced.votes.length, 0);

  const native = await harness();
  native.api.nativeHaptic = true;
  native.pointer('down');
  await native.advance(400);
  native.pointer('up');
  assert.equal(native.votes.length, 0);
});

test('the twentieth hit uses 25ms instead of stacking an 8ms call', async () => {
  const h = await harness();
  for (let i = 0; i < 20; i++) {
    h.pointer('down');
    h.pointer('up');
  }
  assert.equal(h.votes.length, 20);
  assert.deepEqual(h.votes.slice(0, 19).map((v) => v.ms), Array(19).fill(8));
  assert.equal(h.votes[19].ms, 25);
});

test('continuous failures have a finite WS budget and at most five degraded polls per phase', async () => {
  const h = await harness();
  h.api.wake();
  h.api.connectLive();
  await flushMicrotasks();
  for (let round = 0; round < 8; round++) {
    // Keep the same failure phase awake. Calling the real wake path after the
    // cooldown would intentionally start a new phase and reset degradeUsed.
    h.api.lastActivity = h.now();
    if (h.api.liveWs) h.api.liveWs.onclose?.({});
    await h.advance(70000);
    await flushMicrotasks();
  }
  const attempts = h.sockets.length;
  assert.ok(attempts >= 6 && attempts <= 10, `expected one bounded retry burst, got ${attempts}`);
  assert.ok(h.api.degradeUsed >= 1 && h.api.degradeUsed <= 5);
  assert.equal(h.fetchCalls.length, h.api.degradeUsed);
  const atRest = attempts;
  await h.advance(4 * 60000);
  assert.equal(h.sockets.length, atRest, 'inside cooldown there must be no endless handshake loop');
  await h.advance(10 * 60000);
  assert.equal(h.api.degradeUsed, 5);
  assert.equal(h.fetchCalls.length, 5);
  // A genuinely new active phase (online/reset) may try again once.
  h.api.resetBudget();
  h.api.wake();
  h.api.closeLive();
  h.api.liveTimer = 0;
  h.api.connectLive();
  await flushMicrotasks();
  assert.ok(h.sockets.length > atRest);
});

test('hide/show preserves the same failure phase and its degraded-read budget', async () => {
  const h = await harness();
  h.api.wake();
  h.api.connectLive();
  await flushMicrotasks();
  for (let i = 0; i < 3; i++) {
    if (h.api.liveWs) h.api.liveWs.onclose?.({});
    await h.advance(2500);
  }
  assert.ok(h.api.degradeUsed >= 1);
  const used = h.api.degradeUsed;
  h.api.closeLive();
  h.api.wakeLive();
  assert.equal(h.api.degradeUsed, used, 'close/show must not reset used HTTP polls');
});

test('an in-flight degraded snapshot survives ordinary WS epoch changes and stale generations cannot reschedule', async () => {
  const deferred = [];
  const h = await harness({
    fetch: () => new Promise((resolve) => deferred.push(resolve)),
  });
  h.api.wake();
  h.api.startDegrade();
  await flushMicrotasks();
  await h.advance(0);
  assert.equal(deferred.length, 1);
  const oldEpoch = h.api.liveEpoch;
  h.api.connectLive(); // normal WS generation change, while HTTP degradation remains valid
  assert.notEqual(h.api.liveEpoch, oldEpoch);
  const firstCtl = h.api.degradeCtl;
  deferred[0]({ ok: true, json: async () => ({ count: 901 }) });
  await flushMicrotasks();
  await h.advance(0);
  assert.equal(h.api.lastAuthority, 901, 'WS reconnect must not invalidate an independent HTTP request');
  assert.ok(h.api.degradeTimer, 'current HTTP generation may schedule its next poll');

  h.api.stopDegrade();
  h.api.startDegrade();
  await flushMicrotasks();
  await h.advance(0);
  assert.equal(deferred.length, 2);
  h.api.stopDegrade();
  deferred[1]({ ok: true, json: async () => ({ count: 902 }) });
  await flushMicrotasks();
  await h.advance(200000);
  assert.equal(h.api.lastAuthority, 901, 'stale response must not land');
  assert.equal(h.api.degradeTimer, 0, 'stale finally must not schedule another poll');
  assert.notEqual(firstCtl, null);
});

test('POST ACK from a follower tab is shared with same-origin tabs without becoming a haptic event', async () => {
  const h = await harness();
  h.api.confirmed = 84;
  h.api.unsent = 0;
  h.api.inFlight = { id: 'v2.1.batch', amount: 1 };
  h.api.wishBusy = false;
  h.api.paused = false;
  await h.api.flushWish();
  assert.equal(h.api.confirmed, 1000);
  assert.equal(h.votes.length, 0);
  assert.ok(h.api.BC, 'BroadcastChannel should exist in this harness');
  assert.ok(h.api.BC.sent.some((m) => m.type === 'count' && m.count === 1000), JSON.stringify(h.api.BC.sent));
});

test('healthy WS leader activity never starts HTTP degradation', async () => {
  const h = await harness();
  h.api.wake();
  h.api.liveLeader = true;
  h.api.connectLive();
  await flushMicrotasks();
  h.api.wantConnection();
  assert.equal(h.api.degraded, false);
  assert.equal(h.fetchCalls.filter((c) => String(c.url).includes('count.json')).length, 0);
});

test('valid HTTP snapshot is shared once, without echo or haptics', async () => {
  const h = await harness();
  h.api.wake();
  h.api.startDegrade();
  await flushMicrotasks();
  await h.advance(0);
  assert.equal(h.api.lastAuthority, 4242);
  assert.ok(h.api.BC.sent.some((m) => m.type === 'count' && m.count === 4242));
  const echoes = h.api.BC.sent.length;
  const message = h.api.BC.sent[0];
  h.api.BC.onmessage({ data: message });
  assert.equal(h.api.BC.sent.length, echoes, 'receiving a count must not rebroadcast it');
  assert.equal(h.votes.length, 0);
});

test('a stale lock finally callback cannot clear a newer leader state', async () => {
  const requests = [];
  const locks = { request: (...args) => { requests.push(args); return Promise.reject(new Error('stale lock failure')); } };
  const h = await harness({ locks });
  h.api.wantConnection();
  const firstCtl = h.api.lockCtl;
  assert.ok(firstCtl);
  await flushMicrotasks();
  // The rejected request falls back to local reading and clears its own ctl.
  assert.notEqual(h.api.lockCtl, firstCtl);
  h.api.closeLive();
  h.api.wantConnection();
  assert.ok(h.api.lockCtl);
  await flushMicrotasks();
  assert.equal(h.api.liveLeader, true, 'lock failure falls back to a readable leader state');
});

test('first real activity after ten-minute sleep starts a fresh failure phase', async () => {
  const h = await harness();
  h.api.wake();
  h.api.liveTries = 6;
  h.api.degradeUsed = 5;
  h.api.lastActivity = 0;
  await h.advance(600001);
  h.api.wake();
  assert.equal(h.api.liveTries, 0);
  assert.equal(h.api.degradeUsed, 0);
});

test('without a WS URL, leader election is still attempted before HTTP degradation', async () => {
  let requests = 0;
  const locks = { request: () => { requests++; return new Promise(() => {}); } };
  const h = await harness({ locks, noWs: true });
  h.api.wake();
  h.api.wantConnection();
  assert.equal(requests, 1);
  assert.equal(h.api.degraded, false, 'follower waits for the leader instead of polling independently');
});

test('native switch mount failure leaves no input, observer, or native-haptic state', async () => {
  const h = await harness({ native: true });
  h.button.parentElement = { appendChild() {} };
  h.button.offsetWidth = 0;
  const input = h.api.mountNativeSwitch(h.button, () => {});
  assert.equal(input, null);
  assert.equal(h.api.nativeInput, null);
  assert.equal(h.api.nativeRO, null);
  assert.equal(h.api.nativeHaptic, false);
});
