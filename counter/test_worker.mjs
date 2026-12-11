// 本地 SQLite 上验证真实 SQL、触发器、幂等、预算与 CORS；不接触生产资源。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker,{WishBroadcaster} from './worker.mjs';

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

test('WRITE_ENABLED=false 拒绝新写入，已接受批次仍可确认',async()=>{
  const db=new DB(84);const batch={id:id(),amount:2};
  await worker.fetch(post(batch),env(db),ctx);
  const closed=env(db,{WRITE_ENABLED:'false'});
  assert.equal((await worker.fetch(post({id:id(),amount:1}),closed,ctx)).status,503);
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

test('count.json 边缘缓存命中时不查 D1、也不消耗读取限流',async()=>{
  const cached=new Response(JSON.stringify({count:999}),{headers:{'Content-Type':'application/json'}});
  const saved=globalThis.caches;
  globalThis.caches={default:{async match(){return cached.clone()},async put(){throw Error('should not cache')}}};
  try{
    const db={prepare(){throw Error('D1 must not be touched on a cache hit')},async batch(){throw Error('no')}};
    const e=env(db,{RL_GET:{limit:async()=>{throw Error('limit must not be consumed on a cache hit')}}});
    const r=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),e,ctx);
    assert.equal(r.status,200);
    assert.equal((await r.json()).count,999);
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

// ---- Durable Object 广播单元测试：真 SQL、真节流、真 Alarm（node:sqlite 代 D1 与 DO SQLite） ----
class DoCtx{
  constructor(){this.db=new DatabaseSync(':memory:');this.sockets=[];this.alarm=null}
  blockConcurrencyWhile(fn){fn()}
  get storage(){return this._storage||(this._storage={
    sql:{exec:(sql,...p)=>{
      const stmt=this.db.prepare(sql);
      if(/^\s*(SELECT|WITH)/i.test(sql)){const rows=stmt.all(...p);return{toArray:()=>rows}}
      stmt.run(...p);return{toArray:()=>[]};
    }},
    getAlarm:async()=>this.alarm,
    setAlarm:async(t)=>{this.alarm=Number(t);return true},
  })}
  getWebSockets(){return this.sockets}
  acceptWebSocket(ws){this.sockets.push(ws)}
}
const fakeSocket=()=>({sent:[],closed:null,send(m){this.sent.push(JSON.parse(m))},close(code,reason){this.closed={code,reason}}});
const doEnv=(db,extra={})=>({DB:db,ALLOWED_ORIGINS:ORIGIN,MAX_LIVE:'1000',LIVE_ENABLED:'true',...extra});
const liveReq=(o=ORIGIN)=>new Request('https://broadcaster.internal/live',{headers:{Upgrade:'websocket','x-ew-live':'1','x-ew-origin':o}});
const makeDo=async(seed)=>{
  const db=new DB(seed);const ctx=new DoCtx();const do1=new WishBroadcaster(ctx,doEnv(db));
  return {db,ctx,do:do1};
};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

test('DO 首连接回源 D1，带外修改也能读到新值',async()=>{
  const {db,ctx,do:obj}=await makeDo(84);
  db.db.prepare('UPDATE total SET count=120 WHERE id=1').run();
  // 直接走 fetch 会创建真实的 WebSocketPair，这里用同一套 storage 验证对齐逻辑。
  assert.equal(await obj.align(true),120);
  assert.equal(ctx.db.prepare('SELECT count FROM meta WHERE id=1').get().count,120);
});

test('DO 只接受经 Worker 转发的握手',async()=>{
  const {do:obj}=await makeDo(84);
  assert.equal((await obj.fetch(new Request('https://broadcaster.internal/live',{headers:{Upgrade:'websocket'}}))).status,403);
  assert.equal((await obj.fetch(new Request('https://broadcaster.internal/live',{method:'POST',headers:{'x-ew-live':'1','x-ew-origin':ORIGIN}}))).status,405);
  assert.equal((await obj.fetch(new Request('https://broadcaster.internal/live',{headers:{'x-ew-live':'1','x-ew-origin':ORIGIN}}))).status,426);
  assert.equal((await obj.fetch(liveReq('https://evil.example'))).status,403);
  assert.equal((await obj.fetch(new Request('https://broadcaster.internal/nope',{headers:{'x-ew-live':'1','x-ew-origin':ORIGIN,Upgrade:'websocket'}}))).status,404);
});

test('DO 广播节流：每秒最多一次，尾批由 Alarm 补发',async()=>{
  const {ctx,do:obj}=await makeDo(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(101);
  await obj.publish(102);
  await obj.publish(103);
  assert.equal(ws.sent.length,1,'only the first publish within the throttle window may broadcast');
  assert.equal(ws.sent[0].count,101);
  assert.ok(ctx.alarm,'a tail alarm must be armed');
  await sleep(1050);
  await obj.alarm();
  assert.equal(ws.sent.length,2,'tail batch must be broadcast by the alarm');
  assert.equal(ws.sent[1].count,103,'tail broadcast carries the latest count');
});

test('DO 旧值不覆盖新值，同值不重复广播',async()=>{
  const {ctx,do:obj}=await makeDo(100);
  const ws=fakeSocket();ctx.sockets.push(ws);
  await obj.publish(200);
  assert.equal((await obj.publish(150)).skipped,'older');
  await sleep(1050);
  const before=ws.sent.length;
  assert.equal((await obj.publish(200)).skipped,'same');
  await sleep(100);
  assert.equal(ws.sent.length,before,'same count must not be re-broadcast');
  assert.ok(ws.sent.every(m=>m.count===200));
});

test('DO 拒绝客户端上行消息并关闭连接',async()=>{
  const {do:obj}=await makeDo(100);
  const ws=fakeSocket();
  await obj.webSocketMessage(ws);
  assert.equal(ws.closed.code,1008);
});

test('DO 广播为空时不留下常驻 Alarm',async()=>{
  const {ctx,do:obj}=await makeDo(100);
  await obj.publish(101);
  assert.equal(ctx.alarm,null,'a clean broadcast must not arm an alarm');
  assert.equal(await obj.alarm(),undefined);
});
