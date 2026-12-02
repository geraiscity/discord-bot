import test from "node:test";
import assert from "node:assert/strict";
import { WorkLimit, readBoundedBody } from "../src/resource-limits.ts";
test("limite recusa excesso sem enfileirar, libera e não duplica liberação",()=>{
 const limit=new WorkLimit(2);
 const a=limit.acquire(), b=limit.acquire();
 assert.ok(a && b);assert.equal(limit.acquire(),null);
 assert.deepEqual(limit.stats(),{active:2,limit:2,refused:1});
 a();a();assert.equal(limit.stats().active,1);
 const c=limit.acquire();assert.ok(c);b();c();assert.equal(limit.stats().active,0);
});
test("download respeita conteúdo real e preserva bytes",async()=>{
 const buffer=await readBoundedBody(new Response(new Uint8Array([1,2,3])),3);
 assert.deepEqual([...buffer],[1,2,3]);
 await assert.rejects(readBoundedBody(new Response("abcd"),3));
 await assert.rejects(readBoundedBody(new Response("a",{headers:{"content-length":"100"}}),3));
 await assert.rejects(readBoundedBody(new Response("error",{status:404}),10));
});
test("stream acima do limite é cancelado mesmo sem content-length",async()=>{
 let cancelled=false;
 const stream=new ReadableStream({pull(c){c.enqueue(new Uint8Array([1,2,3,4]));},cancel(){cancelled=true;}});
 await assert.rejects(readBoundedBody(new Response(stream),5));
 assert.equal(cancelled,true);
});
test("rajada de 10000 operações não cria fila de trabalho pesado",()=>{
 const gate=new WorkLimit(8);
 const slots=Array.from({length:10000},()=>gate.acquire()).filter(Boolean);
 assert.equal(slots.length,8);assert.equal(gate.stats().refused,9992);
 for(const slot of slots)slot();
 assert.equal(gate.stats().active,0);
});
