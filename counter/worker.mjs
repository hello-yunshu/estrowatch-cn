// EstroWatch CN counter worker (v2 protocol).
// POST /wishes {id:"v2.<utcHour>.<uuid4>", amount:1..100} -> {count}
// GET  /wishes -> {count}                (maintenance / diagnostics only)
// GET  /count.json -> {count,updatedAt}  (public snapshot, edge cached)
const UUID=/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;
const SNAPSHOT_KEY='count.json';
const SNAPSHOT_MAX_AGE=15;
const CACHE_TTL=15;
const MAX_BODY=1024;
const HOUR=3600000;

const json=(body,status=200,extra={})=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra}});
const int=(v,def)=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):def;
const originsOf=env=>String(env.ALLOWED_ORIGINS||env.ALLOWED_ORIGIN||'').split(',').map(x=>x.trim()).filter(Boolean);

function cors(env,request,extra={}){
  const origin=request.headers.get('Origin');
  const allow=originsOf(env);
  const headers={'Vary':'Origin',...extra};
  if(origin&&allow.includes(origin)) headers['Access-Control-Allow-Origin']=origin;
  return headers;
}

function parseBatch(body,nowHour,legacy){
  if(!body||typeof body!=='object')return{error:'invalid'};
  const id=body.id,amount=body.amount;
  if(typeof id!=='string'||id.length>80||!Number.isInteger(amount)||amount<1||amount>100)return{error:'invalid'};
  // 切换窗口：旧版页面发送裸 UUIDv4，无小时桶，按服务端当前小时记录，切换完成后停用。
  if(legacy&&UUID.test(id)&&id.length===36)return{id,amount,hour:nowHour,legacy:true};
  const parts=id.split('.');
  if(parts.length!==3||parts[0]!=='v2')return{error:'invalid'};
  const hour=Number(parts[1]);
  if(!Number.isSafeInteger(hour)||hour<=0)return{error:'invalid'};
  if(!UUID.test(parts[2])||parts[2].length!==36)return{error:'invalid'};
  // 允许 1 小时时钟超前与 3 小时迟到提交，其余按过期或伪造拒绝。
  if(hour>nowHour+1||nowHour-hour>3)return{error:'stale'};
  return{id,amount,hour};
}

async function readBody(request,limit=MAX_BODY){
  const reader=request.body?.getReader();
  if(!reader)return{error:'body'};
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0,raw='';
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.length;
      if(bytes>limit){await reader.cancel();return{error:'size'}}
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
  }catch{return{error:'encoding'}}
  return{raw};
}

async function limited(binding,key){
  if(!binding||typeof binding.limit!=='function')return null;
  try{return (await binding.limit({key})).success}catch{return null}
}

// The client IP is only ever used as an in-memory rate-limit key (60s window). It is never
// stored in D1, never written to logs, and never returned to the client.
async function writeWish(request,env,ctx,now){
  if(String(env.WRITE_ENABLED||'true')==='false')return json({error:'write disabled'},503,cors(env,request,{'Retry-After':'60'}));
  const key=request.headers.get('CF-Connecting-IP')||'unknown';
  const allowed=await limited(env.RL_POST,key);
  if(allowed===null)return json({error:'rate limit unavailable'},503,cors(env,request,{'Retry-After':'30'}));
  if(!allowed)return json({error:'rate limit'},429,cors(env,request,{'Retry-After':'60'}));

  let parsed;
  try{parsed=await readBody(request)}catch{return json({error:'body'},400,cors(env,request))}
  if(parsed.error)return json({error:parsed.error},parsed.error==='size'?413:400,cors(env,request));
  let body;
  try{body=JSON.parse(parsed.raw)}catch{return json({error:'json'},400,cors(env,request))}
  const nowHour=Math.floor(now/HOUR);
  const batch=parseBatch(body,nowHour,String(env.LEGACY_IDS||'false')==='true');
  if(batch.error)return json({error:batch.error},batch.error==='stale'?410:400,cors(env,request));

  const day=new Date(now).toISOString().slice(0,10);
  const budgetWishes=int(env.DAILY_WISHES,100000);
  const budgetBatches=int(env.DAILY_BATCHES,5000);
  const insert=env.DB.prepare(
    `INSERT INTO batches (id, amount, hour, created, day)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM batches WHERE id = ?1)
       AND COALESCE((SELECT wishes FROM daily_budget WHERE day = ?5), 0) + ?2 <= ?6
       AND COALESCE((SELECT batches FROM daily_budget WHERE day = ?5), 0) + 1 <= ?7
     ON CONFLICT(id) DO NOTHING`
  ).bind(batch.id,batch.amount,batch.hour,now,day,budgetWishes,budgetBatches);
  const select=env.DB.prepare(
    'SELECT (SELECT amount FROM batches WHERE id=?1) AS amt, (SELECT count FROM total WHERE id=1) AS count'
  ).bind(batch.id);

  let inserted,row;
  try{
    const out=await env.DB.batch([insert,select]);
    inserted=out?.[0]?.meta?.changes===1;
    row=out?.[1]?.results?.[0];
  }catch{return json({error:'unavailable'},503,cors(env,request,{'Retry-After':'30'}))}

  if(!inserted){
    if(row&&Number.isSafeInteger(row.amt)) return row.amt===batch.amount
      ? json({count:row.count},200,cors(env,request))
      : json({error:'conflict'},409,cors(env,request));
    return json({error:'budget'},429,cors(env,request,{'Retry-After':'300'}));
  }
  if(!row||!Number.isSafeInteger(row.count))return json({error:'unavailable'},503,cors(env,request,{'Retry-After':'30'}));
  ctx.waitUntil(publishSnapshot(env,row.count));
  return json({count:row.count},200,cors(env,request));
}

let lastPublish=0;
async function publishSnapshot(env,count){
  if(!env.SNAPSHOT||typeof env.SNAPSHOT.put!=='function')return false;
  if(!Number.isSafeInteger(count))return false;
  if(Date.now()-lastPublish<SNAPSHOT_MAX_AGE*1000)return true; // 约 15 秒合并写入，尾批由 scheduled 修复
  lastPublish=Date.now();
  for(let attempt=0;attempt<3;attempt++){
    let current=null,etag=null;
    try{
      const obj=await env.SNAPSHOT.get(SNAPSHOT_KEY);
      if(obj){etag=obj.httpEtag;try{current=JSON.parse(await obj.text()).count}catch{current=null}}
    }catch{return false}
    if(Number.isSafeInteger(current)&&current>=count)return true; // 永不回退快照
    const body=JSON.stringify({count,updatedAt:new Date().toISOString()});
    try{
      const put=await env.SNAPSHOT.put(SNAPSHOT_KEY,body,{
        httpMetadata:{contentType:'application/json; charset=utf-8',cacheControl:`public, max-age=${SNAPSHOT_MAX_AGE}`},
        onlyIf:etag?{etag}:new Headers({'If-None-Match':'*'})
      });
      if(put)return true;
    }catch{return false}
  }
  return false;
}

async function snapshotResponse(request,env,ctx){
  const origin=request.headers.get('Origin');
  const allow=originsOf(env);
  if(origin&&!allow.includes(origin))return json({error:'origin'},403,{'Vary':'Origin'});
  let hit=null;
  const cacheKey=new Request(new URL(request.url).origin+'/count.json#o='+encodeURIComponent(origin||'-'),{method:'GET'});
  try{hit=await caches.default.match(cacheKey)}catch{}
  if(hit)return hit;

  let count=null;
  try{
    if(env.SNAPSHOT){
      const obj=await env.SNAPSHOT.get(SNAPSHOT_KEY);
      if(obj){try{const j=JSON.parse(await obj.text());if(Number.isSafeInteger(j.count))count=j.count}catch{}}
    }
    if(count===null){
      const row=await env.DB.prepare('SELECT count FROM total WHERE id=1').first();
      if(row&&Number.isSafeInteger(row.count))count=row.count;
    }
  }catch{}
  if(count===null)return json({error:'unavailable'},503,{'Vary':'Origin','Retry-After':'30'});

  const res=new Response(JSON.stringify({count,updatedAt:new Date().toISOString()}),{headers:{
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':`public, max-age=${CACHE_TTL}`,
    'Vary':'Origin',
    ...(origin&&allow.includes(origin)?{'Access-Control-Allow-Origin':origin}:{}),
    'X-Content-Type-Options':'nosniff'
  }});
  ctx.waitUntil(caches.default.put(cacheKey,res.clone()).catch(()=>{}));
  return res;
}

async function cleanup(env){
  const cutoff=Date.now()-7*24*HOUR;
  try{
    await env.DB.prepare('DELETE FROM batches WHERE id IN (SELECT id FROM batches WHERE created < ?1 LIMIT 2000)').bind(cutoff).run();
    await env.DB.prepare('DELETE FROM daily_budget WHERE day < ?1').bind(new Date(cutoff).toISOString().slice(0,10)).run();
  }catch{}
}

export default{
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    const origin=request.headers.get('Origin');
    const allow=originsOf(env);
    const method=request.method;

    if(method==='OPTIONS'){
      const pre=cors(env,request,{
        'Access-Control-Allow-Methods':'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers':'Content-Type',
        'Access-Control-Max-Age':'600'
      });
      if(!origin||!allow.includes(origin))return new Response(null,{status:403,headers:pre});
      return new Response(null,{status:204,headers:pre});
    }

    if(url.pathname==='/wishes'){
      if(origin&&!allow.includes(origin))return json({error:'origin'},403,{'Vary':'Origin'});
      if(method==='POST')return writeWish(request,env,ctx,Date.now());
      if(method!=='GET'&&method!=='HEAD')return json({error:'method'},405,cors(env,request,{'Allow':'GET, HEAD, POST, OPTIONS'}));
      const key=request.headers.get('CF-Connecting-IP')||'unknown';
      const ok=await limited(env.RL_GET,key);
      if(ok===false)return json({error:'rate limit'},429,cors(env,request,{'Retry-After':'60'}));
      try{
        const row=await env.DB.prepare('SELECT count FROM total WHERE id=1').first();
        if(!row||!Number.isSafeInteger(row.count))throw Error();
        const res=json({count:row.count},200,cors(env,request));
        return method==='HEAD'?new Response(null,{status:200,headers:res.headers}):res;
      }catch{return json({error:'unavailable'},503,cors(env,request,{'Retry-After':'30'}))}
    }

    if(url.pathname==='/count.json'){
      if(method!=='GET'&&method!=='HEAD')return json({error:'method'},405,{'Vary':'Origin','Allow':'GET, HEAD, OPTIONS'});
      const res=await snapshotResponse(request,env,ctx);
      return method==='HEAD'?new Response(null,{status:res.status,headers:res.headers}):res;
    }

    return json({error:'not found'},404,{'Vary':'Origin'});
  },

  async scheduled(event,env,ctx){
    ctx.waitUntil((async()=>{
      try{
        const row=await env.DB.prepare('SELECT count FROM total WHERE id=1').first();
        if(row&&Number.isSafeInteger(row.count))await publishSnapshot(env,row.count);
      }catch{}
      if(event.cron==='10 0 * * *')await cleanup(env);
    })());
  }
};
