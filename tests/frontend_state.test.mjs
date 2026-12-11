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
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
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
    '/* DATA_START */\nconst rawProducts=[];const rawEvents=[];const monitor={counterUrl:"https://api.test/wishes",snapshotUrl:"https://count.test/count.json",wsUrl:"' + (options.noWs ? '' : 'wss://api.test/live') + '"};\n/* DATA_END */');
  const bootstrapAt = source.indexOf('\nfunction render(){');
  if (bootstrapAt < 0) throw new Error('view boundary not found');
  source = source.slice(0, bootstrapAt) + '\n';
  source += `\n;globalThis.__api={
    get unsent(){return unsent},set unsent(v){unsent=v},
    get confirmed(){return confirmed},set confirmed(v){confirmed=v},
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
    get nativeInput(){return nativeInput},get nativeRO(){return nativeRO},get nativeHaptic(){return nativeHaptic},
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

test('a later haptic failure cannot re-arm compensation after an earlier success', async () => {
  let call = 0;
  const h = await harness({ vibrate: () => ++call === 1 });
  h.pointer('down'); // success
  await h.advance(400); // failure, but feedback already succeeded in this gesture
  h.pointer('up');
  assert.equal(h.votes.length, 2, 'no extra release compensation after prior success');
});

test('successful repeat clears pending compensation and release does not add another vibration', async () => {
  let call = 0;
  const h = await harness({ vibrate: () => ++call > 1 });
  h.pointer('down'); // failure reserves one compensation
  await h.advance(400); // success clears it
  h.pointer('up');
  assert.equal(h.votes.length, 2);
  assert.deepEqual(h.votes.map((v) => v.ms), [8, 8]);
});

test('failed gesture gets at most one normal-release compensation; cancellation gets none', async () => {
  const normal = await harness({ vibrate: () => false });
  normal.pointer('down');
  await normal.advance(450);
  normal.pointer('up');
  const calls = normal.votes.length;
  assert.equal(calls, 3, 'initial + one repeat + one release compensation');
  await normal.advance(300);
  assert.equal(normal.votes.length, calls);

  const cancelled = await harness({ vibrate: () => false });
  cancelled.pointer('down');
  await cancelled.advance(450);
  cancelled.pointer('cancel');
  assert.equal(cancelled.votes.length, 2, 'cancel must not flush compensation');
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
