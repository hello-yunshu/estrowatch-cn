import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';
const origin='https://example.com';
function env(){let count=0;const ids=new Set();return {ALLOWED_ORIGIN:origin,RATE_LIMIT:{limit:async()=>({success:true})},DB:{prepare(sql){return {bind(id,amount){return {run:async()=>{if(!ids.has(id)){ids.add(id);count+=amount}}}},first:async()=>({count})}}}}}
const post=(body,o=origin)=>new Request('https://worker.example/wishes',{method:'POST',headers:{Origin:o,'Content-Type':'application/json'},body:JSON.stringify(body)});
test('valid replay is idempotent',async()=>{const e=env(),body={id:'12345678-1234-4234-8234-123456789abc',amount:3};for(let i=0;i<2;i++){const r=await worker.fetch(post(body),e);assert.equal(r.status,200);assert.equal((await r.json()).count,3)}});
test('reject origin and malformed UUID',async()=>{const e=env();assert.equal((await worker.fetch(post({},'https://other.example'),e)).status,403);assert.equal((await worker.fetch(post({id:'-'.repeat(36),amount:1}),e)).status,400)});
test('fail closed without limiter',async()=>{const e=env();delete e.RATE_LIMIT;assert.equal((await worker.fetch(post({}),e)).status,503)});
