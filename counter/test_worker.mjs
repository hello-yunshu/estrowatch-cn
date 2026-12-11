// 本地 SQLite 上验证真实 SQL、触发器、幂等、预算与 CORS；不接触生产资源。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker.mjs';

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

test('R2 快照条件写入且不回退',async()=>{
  const db=new DB(100);const bucket=new Bucket();const e=env(db,{SNAPSHOT:bucket});
  await worker.fetch(post({id:id(),amount:3}),e,ctx);
  await settle();
  assert.equal(JSON.parse(bucket.obj.body).count,103);
  const again=await worker.fetch(new Request('https://count.estrowatch.hey.run/count.json',{headers:{Origin:ORIGIN}}),e,ctx);
  assert.equal((await again.json()).count,103);
  await settle();
  assert.equal(JSON.parse(bucket.obj.body).count,103);
});

test('并发同 ID 不双增',async()=>{
  const db=new DB(0);const batch={id:id(),amount:10};
  const results=await Promise.all(Array.from({length:5},()=>worker.fetch(post(batch),env(db),ctx)));
  const counts=await Promise.all(results.map(r=>r.json()));
  assert.ok(results.every(r=>r.status===200));
  assert.ok(counts.every(c=>c.count===10));
  assert.equal(db.total(),10);
});
