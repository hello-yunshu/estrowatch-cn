export default {async fetch(request, env) {
 const origin=request.headers.get('Origin');
 const allowed=env.ALLOWED_ORIGIN;
 const headers={'Content-Type':'application/json','Cache-Control':'no-store','Vary':'Origin'};
 if(origin===allowed) headers['Access-Control-Allow-Origin']=allowed;
 const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
 if(origin && origin!==allowed) return reply({error:'origin'},403);
 if(new URL(request.url).pathname!='/wishes') return reply({error:'not found'},404);
 if(request.method==='OPTIONS'){headers['Access-Control-Allow-Methods']='GET, POST, OPTIONS';headers['Access-Control-Allow-Headers']='Content-Type';return new Response(null,{status:204,headers});}
 try {
 if(request.method==='POST'){
 if(!origin || origin!==allowed) return reply({error:'origin'},403);
 if(!env.RATE_LIMIT)return reply({error:'rate limit unavailable'},503);
 if(!(await env.RATE_LIMIT.limit({key:request.headers.get('CF-Connecting-IP')||'unknown'})).success) return reply({error:'rate limit'},429);
 const reader=request.body?.getReader(); if(!reader)return reply({error:'body'},400);
 let bytes=0, chunks=[]; while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>512){await reader.cancel();return reply({error:'size'},413);}chunks.push(value);}
 let body;try{body=JSON.parse(await new Blob(chunks).text());}catch{return reply({error:'json'},400);}
 if(!body || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id)||!Number.isInteger(body.amount)||body.amount<1||body.amount>20)return reply({error:'invalid'},400);
 await env.DB.prepare('INSERT OR IGNORE INTO wishes VALUES (?, ?, ?)').bind(body.id,body.amount,Date.now()).run();
 }else if(request.method!=='GET')return reply({error:'method'},405);
 const row=await env.DB.prepare('SELECT count FROM total WHERE id=1').first();return reply({count:row.count});
 }catch{return reply({error:'unavailable'},503);}
}};
