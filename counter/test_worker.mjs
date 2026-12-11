// 本地 SQLite 上验证真实 SQL、触发器、幂等、预算与 CORS；不接触生产资源。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker.mjs';
import {WishBroadcastCore, LIVE_THROTTLE_MS} from './broadcast-core.mjs';

const ROOT=new URL('../',import.meta.url);
const schema=readFileSync(new URL('counter/schema.sql',ROOT),'utf8');
const migration=readFileSync(new URL('counter/migrations/0002_v2_batches.sql',ROOT),'utf8');
const ORIGIN='https://estrowatch.hey.run';

class Stmt{
  constructor(db,sql,params=[]){this.db=db;this.sql=sql;this.params=params}
  bind(...params){return new Stmt(this.db,this.sql,params)}
  all(){return this.db.prepare(this.sql).all(...this.params)}
  async first(){return this.db.prepare(this.sql).get(...this.params)??null}
  async run(){const r=this.db.prepare(this.sql).run(...this.params);return{meta:{changes:Number(r.changes)}}}
}
class DB{
  constructor(seed){this.db=new DatabaseSync(':memory:');this.db.exec(schema);if(seed)this.db.prepare('UPDATE total SET count=?1 WHERE id=1').run(seed);this.db.exec(migration)}
  prepare(sql){return new Stmt(this.db,sql)}
  async batch(stmts){
    this.db.exec('BEGIN');
    const out=[];
    try{
      for(const s of stmts){
        if(/^\s*SELECT/i.test(s.sql))out.push({results:s.all(),meta:{changes:0}});
        else{const r=this.db.prepare(s.sql).run(...s.params);out.push({results:[],meta:{changes:Number(r.changes)}})}
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e}
    return out;
  }
  total(){return this.db.prepare('SELECT count FROM total WHERE id=1').get().count}
  batches(){return this.db.prepare('SELECT count(*) c FROM batches').get().c}
}
class Bucket{
  constructor(){this.obj=null}
  async get(){return this.obj?{httpEtag:this.obj.etag,text:async()=>this.obj.body}:null}
  async put(key,body,opts){
    const count=JSON.parse(body).count;
    if(this.obj){
      const cur=JSON.parse(this.obj.body).count;
      if(opts.onlyIf?.etag&&opts.onlyIf.etag!==this.obj.etag)return null;
      if(cur>=count)return null;
    }else if(opts.onlyIf instanceof Headers&&opts.onlyIf.get('If-None-Match')!=='*')return null;
    this.obj={body,etag:'"'+count+'"'};
    return{key};
  }
}
globalThis.caches={default:{async match(){return undefined},async put(){return undefined}}};

const env=(db,extra={})=>({
  DB:db,
  ALLOWED_ORIGINS:ORIGIN+',https://hello-yunshu.github.io',
  RL_POST:{limit:async()=>({success:true})},
  RL_GET:{limit:async()=>({success:true})},
  ...extra
});
const ctx={waitUntil(p){ctx.pending.push(p)},pending:[]};
const post=(body,o=ORIGIN)=>new Request('https://api.estrowatch.hey.run/wishes',{method:'POST',headers:{Origin:o,'Content-Type':'application/json','CF-Connecting-IP':'1.2.3.4'},body:typeof body==='string'?body:JSON.stringify(body)});
const id=(hour=Math.floor(Date.now()/3600000),u=crypto.randomUUID())=>`v2.${hour}.${u}`;
const settle=async()=>{const p=ctx.pending;ctx.pending=[];await Promise.all(p)};

test('v2 迁移保留既有累计值',()=>{
  const db=new DB(1286032);
  assert.equal(db.total(),1286032);
  assert.equal(db.batches(),0);
});

test('首次写入原子增长并返回新总数',async()=>{
  const db=new DB(84);
  const r=await worker.fetch(post({id:id(),amount:3}),env(db),ctx);
  assert.equal(r.status,200);
  assert.equal((await r.json()).count,87);
  assert.equal(db.total(),87);
});

test('同 ID 同数量幂等，不双增',async()=>{
  const db=new DB(84);const batch={id:id(),amount:5};
  for(let i=0;i<3;i++){
    const r=await worker.fetch(post(batch),env(db),ctx);
    assert.equal(r.status,200);
    assert.equal((await r.json()).count,89);
  }
  assert.equal(db.total(),89);
});

test('同 ID 不同数量拒绝且不改总数',async()=>{
  const db=new DB(84);const batch={id:id(),amount:5};
  await worker.fetch(post(batch),env(db),ctx);
  assert.equal((await worker.fetch(post({...batch,amount:6}),env(db),ctx)).status,409);
  assert.equal(db.total(),89);
});

test('过旧与超前小时桶被拒绝',async()=>{
  const db=new DB(84);
  const hour=Math.floor(Date.now()/3600000);
  assert.equal((await worker.fetch(post({id:id(hour-5),amount:1}),env(db),ctx)).status,410);
  assert.equal((await worker.fetch(post({id:id(hour+3),amount:1}),env(db),ctx)).status,410);
  assert.equal(db.total(),84);
});

test('日预算耗尽拒绝新批次，累计不变',async()=>{
  const db=new DB(0);const e=env(db,{DAILY_WISHES:'5'});
  assert.equal((await worker.fetch(post({id:id(),amount:4}),e,ctx)).status,200);
  const r=await worker.fetch(post({id:id(),amount:4}),e,ctx);
  assert.equal(r.status,429);
  assert.equal(r.headers.get('Retry-After'),'300');
  assert.equal(db.total(),4);
});

test('无真实限流绑定 fail closed',async()=>{
  const db=new DB(84);const e=env(db,{RL_POST:undefined});
  assert.equal((await worker.fetch(post({id:id(),amount:1}),e,ctx)).status,503);
  assert.equal(db.total(),84);
});

test('WRITE_ENABLED=false 拒绝新写入，但已接受批次重放仍返回 ACK 且不双增',async()=>{
  const db=new DB(84);const batch={id:id(),amount:2};
  await worker.fetch(post(batch),env(db),ctx);
  assert.equal(db.total(),86);
  const closed=env(db,{WRITE_ENABLED:'false'});
  // 客户端可能因 ACK 丢失而用原 ID 重提：必须原地确认，否则会永远卡在 inFlight。
  const replay=await worker.fetch(post(batch),closed,ctx);
  assert.equal(replay.status,200,'已接受批次的重放必须返回 ACK');
  assert.equal((await replay.json()).count,86);
  assert.equal(db.total(),86,'重放不得再增加计数');
  // 同 ID 不同数量仍是冲突，不能被当成成功。
  assert.equal((await worker.fetch(post({...batch,amount:3}),closed,ctx)).status,409);
  // 未接受过的新批次：明确关闭并给重试秒数。
  const fresh=await worker.fetch(post({id:id(),amount:1}),closed,ctx);
  assert.equal(fresh.status,503);
  assert.equal(fresh.headers.get('Retry-After'),'60');
  assert.equal(db.total(),86);
});

test('CORS 精确来源与预检',async()=>{
  const db=new DB(84);
  const good=await worker.fetch(post({id:id(),amount:1}),env(db),ctx);
  assert.equal(good.headers.get('Access-Control-Allow-Origin'),ORIGIN);
  assert.equal(good.headers.get('Vary'),'Origin');
  assert.equal((await worker.fetch(post({id:id(),amount:1},'https://evil.example'),env(db),ctx)).status,403);
  const pre=await worker.fetch(new Request('https://api.estrowatch.hey.run/wishes',{method:'OPTIONS',headers:{Origin:ORIGIN}}),env(db),ctx);
  assert.equal(pre.status,204);
  assert.match(pre.headers.get('Access-Control-Allow-Methods'),/POST/);
  assert.equal(pre.headers.get('Access-Control-Max-Age'),'600');
  assert.equal((await worker.fetch(new Request('https://api.estrowatch.hey.run/wishes',{method:'OPTIONS',headers:{Origin:'https://evil.example'}}),env(db),ctx)).status,403);
});

test('方法、路径、正文与数值校验',async()=>{
  const db=new DB(84);const e=env(db);
  assert.equal((await worker.fetch(new Request('https://api.estrowatch.hey.run/wishes',{method:'PUT',headers:{Origin:ORIGIN}}),e,ctx)).status,405);
  assert.equal((await worker.fetch(new Request('https://api.estrowatch.hey.run/nope',{headers:{Origin:ORIGIN}}),e,ctx)).status,404);
  assert.equal((await worker.fetch(post({id:id(),amount:0}),e,ctx)).status,400);
  assert.equal((await worker.fetch(post({id:id(),amount:101}),e,ctx)).status,400);
  assert.equal((await worker.fetch(post({id:'v2.123.not-a-uuid',amount:1}),e,ctx)).status,400);
  assert.equal((await worker.fetch(post('x'.repeat(2000)),e,ctx)).status,413);
  assert.equal((await worker.fetch(post('not json'),e,ctx)).status,400);
  assert.equal(db.total(),84);
});

test('GET /wishes 维护用，no-store',async()=>{
  const db=new DB(84);
  const r=await worker.fetch(new Request('https://api.estrowatch.hey.run/wishes',{headers:{Origin:ORIGIN}}),env(db),ctx);
  assert.equal(r.status,200);
  assert.equal((await r.json()).count,84);
  assert.equal(r.headers.get('Cache-Control'),'no-store');
});

test('count.json 无 R2 时回退 D1，带 15 秒缓存与 CORS',async()=>{
  const db=new DB(1286032);
  const r=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),env(db),ctx);
  assert.equal(r.status,200);
  assert.equal((await r.json()).count,1286032);
  assert.match(r.headers.get('Cache-Control'),/max-age=15/);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'),ORIGIN);
  await settle();
});

test('count.json 缓存命中不读 D1，但仍先扣读取限流',async()=>{
  const cached=new Response(JSON.stringify({count:999}),{headers:{'Content-Type':'application/json'}});
  const saved=globalThis.caches;
  globalThis.caches={default:{async match(){return cached.clone()},async put(){throw Error('should not cache')}}};
  try{
    const db={prepare(){throw Error('D1 must not be touched on a cache hit')},async batch(){throw Error('no')}};
    let calls=0;
    const e=env(db,{RL_GET:{limit:async()=>{calls++;return{success:true}}}});
    const r=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),e,ctx);
    assert.equal(r.status,200);
    assert.equal((await r.json()).count,999);
    assert.equal(calls,1,'缓存命中同样消耗 Worker 请求，必须计入读取限流');
    const blocked=await worker.fetch(
      new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),
      env(db,{RL_GET:{limit:async()=>({success:false})}}),
      ctx
    );
    assert.equal(blocked.status,429,'限流命中时不得把缓存内容当免费额度返回');
  }finally{globalThis.caches=saved}
});

test('count.json 缓存未命中且限流不可用时失败关闭，不绕过限流读 D1',async()=>{
  const db={prepare(){throw Error('D1 must not be read')},async batch(){throw Error('no')}};
  const e=env(db,{RL_GET:{limit:async()=>{throw Error('binding down')}}});
  const r=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),e,ctx);
  assert.equal(r.status,503);
  assert.equal(r.headers.get('Retry-After'),'30');
});

test('count.json 读取限流命中返回 429',async()=>{
  const db=new DB(84);
  const e=env(db,{RL_GET:{limit:async()=>({success:false})}});
  const r=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),e,ctx);
  assert.equal(r.status,429);
  assert.equal(r.headers.get('Retry-After'),'60');
});

test('广播失败不影响写入结果',async()=>{
  const db=new DB(84);
  const e=env(db,{BROADCAST:{idFromName:()=>'x',get:()=>({publish:async()=>{throw Error('do down')}})}});
  const r=await worker.fetch(post({id:id(),amount:2}),e,ctx);
  assert.equal(r.status,200);
  assert.equal((await r.json()).count,86);
  await settle();
  assert.equal(db.total(),86);
});

test('/live 只接受合法 WebSocket 握手',async()=>{
  const db=new DB(84);const e=env(db);
  const plain=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{headers:{Origin:ORIGIN}}),e);
  assert.equal(plain.status,426);
  const wrongOrigin=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{headers:{Origin:'https://evil.example',Upgrade:'websocket'}}),e);
  assert.equal(wrongOrigin.status,403);
  const noOrigin=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{headers:{Upgrade:'websocket'}}),e);
  assert.equal(noOrigin.status,403);
  const post2=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{method:'POST',headers:{Origin:ORIGIN,Upgrade:'websocket'}}),e);
  assert.equal(post2.status,405);
  // 没有 DO 绑定或实时被关闭时，给出可降级的 503，而不是假装连上。
  const noDo=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{headers:{Origin:ORIGIN,Upgrade:'websocket'}}),e);
  assert.equal(noDo.status,503);
  const off=await worker.fetch(new Request('https://api.estrowatch.hey.run/live',{headers:{Origin:ORIGIN,Upgrade:'websocket'}}),env(db,{LIVE_ENABLED:'false'}));
  assert.equal(off.status,503);
  assert.equal(off.headers.get('Retry-After'),'60');
});

test('并发同 ID 不双增',async()=>{
  const db=new DB(0);const batch={id:id(),amount:10};
  const results=await Promise.all(Array.from({length:5},()=>worker.fetch(post(batch),env(db),ctx)));
  const counts=await Promise.all(results.map(r=>r.json()));
  assert.ok(results.every(r=>r.status===200));
  assert.ok(counts.every(c=>c.count===10));
  assert.equal(db.total(),10);
});

// ---- 广播核心单元测试：真 SQL、真节流、真 Alarm（node:sqlite 代 D1 与 DO SQLite 存储） ----
// 生产入口类 WishBroadcaster 继承 cloudflare:workers 的 DurableObject，Node 无法解析该协议；
// 这里测的是与运行时无关的同一份核心逻辑，入口类/RPC/101 由真实 workerd 集成测试覆盖。
class DoCtx{
  constructor(){this.db=new DatabaseSync(':memory:');this.sockets=[];this.alarm=null}
  blockConcurrencyWhile(fn){const p=fn();if(p&&typeof p.catch==='function')this.pending=p;return p}
  get storage(){return this._storage||(this._storage={
    sql:{exec:(sql,...p)=>{
      const stmt=this.db.prepare(sql);
      if(/^\s*(SELECT|WITH)/i.test(sql)){const rows=stmt.all(...p);return{toArray:()=>rows}}
      stmt.run(...p);return{toArray:()=>[]};
    }},
    getAlarm:async()=>this.alarm,
    setAlarm:async(t)=>{this.alarm=Number(t);return true},
    deleteAlarm:async()=>{this.alarm=null},
  })}
  getWebSockets(){return this.sockets}
  acceptWebSocket(ws){this.sockets.push(ws)}
}
const fakeSocket=()=>({sent:[],closed:null,send(m){this.sent.push(JSON.parse(m))},close(code,reason){this.closed={code,reason}}});
const doEnv=(db,extra={})=>({DB:db,ALLOWED_ORIGINS:ORIGIN,MAX_LIVE:'1000',LIVE_ENABLED:'true',...extra});
const liveReq=(o=ORIGIN)=>new Request('https://broadcaster.internal/live',{headers:{Upgrade:'websocket','x-ew-live':'1','x-ew-origin':o}});

// 可控时钟：节流与对齐窗口都按 now() 判定，避免用真实 sleep 抖动。
const core=(seed,extra={})=>{
  const db=new DB(seed);const ctx=new DoCtx();const t={now:1_000_000};
  const obj=new WishBroadcastCore(ctx,doEnv(db,extra),()=>t.now);
  return {db,ctx,obj,t};
};
const tick=(t,ms=LIVE_THROTTLE_MS+1)=>{t.now+=ms};

test('DO 首连接强制回源 D1，带外修改也能读到新值',async()=>{
  const {db,ctx,obj}=core(84);
  db.db.prepare('UPDATE total SET count=120 WHERE id=1').run();
  assert.equal(await obj.align(true),120);
  assert.equal(obj.meta().known,120);
  assert.equal(ctx.storage.sql.exec('SELECT count FROM meta WHERE id=1').toArray()[0].count,120);
});

test('DO 只接受经 Worker 转发的握手',async()=>{
  const {obj}=core(84);
  assert.equal((await obj.upgrade(new Request('https://broadcaster.internal/live',{headers:{Upgrade:'websocket'}}))).status,403);
  assert.equal((await obj.upgrade(new Request('https://broadcaster.internal/live',{method:'POST',headers:{'x-ew-live':'1','x-ew-origin':ORIGIN}}))).status,405);
  assert.equal((await obj.upgrade(new Request('https://broadcaster.internal/live',{headers:{'x-ew-live':'1','x-ew-origin':ORIGIN}}))).status,426);
  assert.equal((await obj.upgrade(liveReq('https://evil.example'))).status,403);
  assert.equal((await obj.upgrade(new Request('https://broadcaster.internal/nope',{headers:{'x-ew-live':'1','x-ew-origin':ORIGIN,Upgrade:'websocket'}}))).status,404);
  const ok=await obj.upgrade(liveReq());
  assert.equal(ok.count,84);
  assert.ok(ok.updatedAt,'首帧必须带 updatedAt');
});

test('连接数达到 MAX_LIVE 时拒绝新连接并给出重试秒数',async()=>{
  const {ctx,obj}=core(84,{MAX_LIVE:'1'});
  ctx.sockets.push(fakeSocket());
  const r=await obj.upgrade(liveReq());
  assert.equal(r.status,503);
  assert.equal(r.retry,30);
});

test('D1 不可读时不伪造首帧，返回可降级的 503',async()=>{
  const ctx=new DoCtx();
  const down={prepare:()=>({bind(){return this},first:async()=>{throw Error('d1 down')}})};
  const obj=new WishBroadcastCore(ctx,doEnv(down),()=>1_000_000);
  const r=await obj.upgrade(liveReq());
  assert.equal(r.status,503);
  assert.equal(r.retry,30);
  assert.equal(r.error,'sync unavailable');
});

test('DO 广播节流：每秒最多一次，尾批由 Alarm 补发',async()=>{
  const {ctx,obj,t}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(101);
  await obj.publish(102);
  await obj.publish(103);
  assert.equal(ws.sent.length,1,'节流窗口内只允许一次广播');
  assert.equal(ws.sent[0].count,101);
  assert.equal(ctx.alarm,t.now+LIVE_THROTTLE_MS,'必须有一次性 Alarm 补发尾批');
  tick(t);
  ctx.alarm=null; // 真实 Durable Object 触发 alarm 后会自动清除已设置的 Alarm
  await obj.alarm();
  assert.equal(ws.sent.length,2,'尾批必须由 Alarm 补发');
  assert.equal(ws.sent[1].count,103,'尾批广播携带最新值');
  assert.equal(obj.meta().pending,false);
});

test('DO 旧值不覆盖新值，同值不重复广播',async()=>{
  const {ctx,obj,t}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(200);
  assert.equal((await obj.publish(150)).skipped,'older');
  tick(t);
  assert.equal((await obj.publish(200)).skipped,'same');
  assert.equal(ws.sent.length,1,'相同数值不得重复广播');
  assert.ok(ws.sent.every(m=>m.count===200));
});

test('DO 无变化时不留下常驻 Alarm',async()=>{
  const {ctx,obj}=core(100);
  await obj.publish(101);
  assert.equal(ctx.alarm,null,'干净的广播不得留下 Alarm');
  assert.equal(await obj.alarm(),undefined);
  assert.equal(ctx.alarm,null);
});

test('DO 拒绝客户端上行消息并关闭连接',async()=>{
  const {obj}=core(100);
  const ws=fakeSocket();
  await obj.onMessage(ws);
  assert.equal(ws.closed.code,1008);
});

test('单连接发送失败只关闭该连接，其余连接照常收到',async()=>{
  const {ctx,obj}=core(100);
  const bad={closed:null,send(){throw Error('gone')},close(c,r){this.closed={code:c,reason:r}}};
  const good=fakeSocket();
  ctx.sockets.push(bad,good);
  await obj.publish(100);
  assert.equal(bad.closed?.code,1008);
  assert.equal(good.sent.length,1);
  assert.equal(good.sent[0].count,100);
});

test('align 的旧查询返回前若有更新的 publish，不得把已知值写回旧值',async()=>{
  // 慢 D1：READ 先取值，再挂起，返回时值已过期——正是回退风险的发生条件。
  const db=new DB(100);
  let release;const gate=new Promise(r=>{release=r});
  const slow={prepare:sql=>{
    const st=db.prepare(sql);
    const wrap=s=>({bind:(...a)=>wrap(s.bind(...a)),first:async()=>{const v=await s.first();await gate;return v}});
    return wrap(st);
  }};
  const ctx=new DoCtx();
  const obj=new WishBroadcastCore(ctx,doEnv(slow),()=>1_000_000);
  const ws=fakeSocket();ctx.sockets.push(ws);

  const aligning=obj.align(true);          // 冷启动回源，读到 100 后被挂起
  await obj.publish(150);                  // 期间 D1 已推进，较新的 publish 先到
  assert.equal(ws.sent.at(-1).count,150);
  release();
  await aligning;

  const m=obj.meta();
  assert.equal(m.known,150,'并发 align 不得让最新已知值回退到 100');
  assert.equal(m.emitted,150,'也不得把已广播值写回旧值');
  assert.ok(ws.sent.every(x=>x.count===150),'不得把旧值广播给客户端');
});

test('align 拿到比已广播值更新的权威值时补播，不留“同值跳过”死角',async()=>{
  const {db,ctx,obj,t}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(100);
  assert.equal(ws.sent.length,1);

  // 模拟「D1 已提交但广播 RPC 丢了」：只有 align 能看到这个新值。
  db.db.prepare('UPDATE total SET count=140 WHERE id=1').run();
  tick(t); // 越过节流窗口，剩下的判定只该看「是否已广播」
  await obj.align(true);
  assert.equal(ws.sent.length,2,'align 发现新值必须补播');
  assert.equal(ws.sent[1].count,140);

  // 紧接在窗口内的新值至少要被排队，不能因为“同值”直接吞掉。
  db.db.prepare('UPDATE total SET count=155 WHERE id=1').run();
  const queued=await obj.align(true);
  assert.equal(queued,155);
  assert.equal(obj.meta().pending,true,'窗口内发现的新值必须留成待播状态');
  assert.ok(ctx.alarm,'待播状态必须排一个一次性 Alarm');

  // 后续 publish 到达同一数值时不能因为“同值”而跳过（emitted 已追上）。
  db.db.prepare('UPDATE total SET count=160 WHERE id=1').run();
  tick(t);
  await obj.publish(160);
  assert.equal(ws.sent.at(-1).count,160,'尾随 publish 必须能发出，不能被同值判定吞掉');
});

test('LIVE_ENABLED=false 关闭已连连接、清掉待发 Alarm、不再广播',async()=>{
  const {ctx,obj,t}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(100);
  assert.equal(ws.sent.length,1);

  await obj.publish(101);                 // 落进节流窗口 → 必须排队等 Alarm
  assert.equal(ws.sent.length,1,'窗口内不广播');
  assert.ok(ctx.alarm,'待发尾批会先排一个 Alarm');

  obj.env.LIVE_ENABLED='false';
  await obj.publish(120);                 // 关闭后的第一次调用负责收尾
  assert.equal(ws.closed?.code,1008,'关闭实时必须断开已有连接');
  assert.equal(ctx.alarm,null,'待发 Alarm 必须清掉');
  assert.ok(ws.sent.every(m=>m.count<=101),'关闭后不得再推送新值');

  const r=await obj.upgrade(liveReq());
  assert.equal(r.status,503);
  assert.equal(r.retry,60);
});

test('LIVE_ENABLED=false 且计数没变：cron 的一次 publish 也要断连接、清 Alarm',async()=>{
  const {ctx,obj}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(100);
  assert.equal(ws.sent.length,1);
  obj.env.LIVE_ENABLED='false';
  // 计数没有变化：不能因为「同值跳过」就把残留连接留在那里。
  const r=await obj.publish(100);
  assert.equal(r.skipped,'disabled');
  assert.equal(ws.closed?.code,1008,'even an unchanged count must still close sockets when live is off');
  assert.equal(ctx.alarm,null);
  assert.equal(obj.meta().syncAt,0,'must force a re-align on the next enable');
});

test('重新开启实时后首个连接必须先对齐 D1，不拿关闭前的旧值当首帧',async()=>{
  const {db,ctx,obj}=core(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(100);
  obj.env.LIVE_ENABLED='false';
  await obj.publish(100);
  db.db.prepare('UPDATE total SET count=500 WHERE id=1').run();
  obj.env.LIVE_ENABLED='true';
  // 真实 DO 在 close 之后不会再把该连接列入 getWebSockets()。
  ctx.sockets.length=0;
  const r=await obj.upgrade(liveReq());
  assert.equal(r.count,500,'重新开启后首个连接必须回源');
});

test('休眠唤醒复用同一 storage 不丢已知值，冷启动首连接仍强制回源',async()=>{
  const db=new DB(100);const ctx=new DoCtx();
  const first=new WishBroadcastCore(ctx,doEnv(db),()=>1_000_000);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await first.publish(100);
  db.db.prepare('UPDATE total SET count=180 WHERE id=1').run();

  // 新实例（休眠唤醒 / 重新部署）复用同一份 DO SQLite：缓存值仍在，但必须重新对齐。
  const second=new WishBroadcastCore(ctx,doEnv(db),()=>1_000_000);
  assert.equal(second.meta().known,100,'已知值随 storage 存活');
  ctx.sockets.length=0;
  const r=await second.upgrade(liveReq());
  assert.equal(r.count,180,'冷启动首个连接必须回源，不能拿休眠前的缓存糊弄首帧');
});

test('旧版 meta 表没有 emitted 列时补列即可，不重建对象',async()=>{
  const ctx=new DoCtx();
  ctx.db.exec(`CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK (id=1), count INTEGER, updated TEXT,
    pending INTEGER NOT NULL DEFAULT 0, broadcast_at INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0, sync_at INTEGER NOT NULL DEFAULT 0)`);
  ctx.db.prepare('INSERT INTO meta (id,count,updated,sync_at) VALUES (1,84,?,?)').run('2026-01-01T00:00:00.000Z',1_000_000);
  const obj=new WishBroadcastCore(ctx,doEnv(new DB(84)),()=>1_000_000);
  const m=obj.meta();
  assert.equal(m.known,84,'补列不得丢失已有计数');
  assert.equal(m.emitted,null);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.maybeEmit();
  assert.equal(ws.sent[0].count,84,'迁移后第一次广播必须发出既有值');
});
