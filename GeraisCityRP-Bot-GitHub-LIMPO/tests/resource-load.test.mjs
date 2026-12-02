import test from "node:test";
import assert from "node:assert/strict";
import { WorkLimit, readBoundedBody } from "../src/resource-limits.ts";
import { setImmediate as yieldLoop } from "node:timers/promises";
test("carga sintética: 50 rajadas concorrentes de 200 operações, liberação inclusive em erro",async()=>{
 const gate=new WorkLimit(8);
 let max=0,completed=0,failed=0;
 for(let wave=0;wave<50;wave++){
  await Promise.all(Array.from({length:200},async(_,i)=>{
   const release=gate.acquire();if(!release)return;
   max=Math.max(max,gate.stats().active);
   try{
    await yieldLoop();
    if(i%7===0)throw Error("falha simulada");
    const bytes=await readBoundedBody(new Response(new Uint8Array(4096)),4096);
    assert.equal(bytes.length,4096);completed++;
   }catch(e){if(e.message!=="falha simulada")throw e;failed++;}
   finally{release();}
  }));
  assert.equal(gate.stats().active,0);
 }
 assert.equal(max,8);assert.equal(completed+failed,400);
 assert.equal(gate.stats().refused,9600);
 assert.ok(failed>0);
});
