import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { WorkLimit } from "../src/resource-limits.ts";
import { sampleRuntime, runtimeSample } from "../src/runtime-monitor.ts";

// Exercício sintético de ciclos consecutivos; não simula a API nem o host real.
test("1000 ciclos de sobrecarga, falhas e recuperação sem vagas presas", async () => {
 const normal = new WorkLimit(8), urgent = new WorkLimit(4);
 for(let cycle=0;cycle<1000;cycle++){
  const work=(gate,count)=>Promise.all(Array.from({length:count},async(_,i)=>{
   const release=gate.acquire();if(!release)return;
   try{await yieldLoop();if(i%3===0)throw new Error("falha simulada");}
   catch(e){if(e.message!=="falha simulada")throw e;}
   finally{release();}
  }));
  await Promise.all([work(normal,24),work(urgent,12)]);
  assert.equal(normal.stats().active,0);
  assert.equal(urgent.stats().active,0);
  if(cycle%100===0){sampleRuntime();assert.ok(runtimeSample().rssMiB>0);}
 }
 assert.equal(normal.stats().refused,16000);
 assert.equal(urgent.stats().refused,8000);
});
