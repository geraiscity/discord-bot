import test from "node:test";
import assert from "node:assert/strict";
import { cpuPercent, sampleRuntime, runtimeSample, startRuntimeMonitor, stopRuntimeMonitor } from "../src/runtime-monitor.ts";
test("CPU normalizada por tempo de parede, inclusive acima de um núcleo",()=>{
 assert.equal(cpuPercent(500000,1000),50);
 assert.equal(cpuPercent(1500000,1000),150);
 assert.equal(cpuPercent(0,0),null);
 assert.equal(cpuPercent(-1,1000),null);
});
test("monitor mantém somente uma amostra e fornece valores finitos",()=>{
 startRuntimeMonitor();
 try {
  const a=sampleRuntime();
  for(const key of ["rssMiB","heapUsedMiB","heapTotalMiB","heapLimitMiB","externalMiB","uptimeSeconds"]) assert.ok(Number.isFinite(a[key]) && a[key]>=0);
  assert.ok(a.rssMiB>0 && a.heapLimitMiB>0);
  const b=runtimeSample(); b.rssMiB=0;
  assert.ok(runtimeSample().rssMiB>0);
  startRuntimeMonitor();
 } finally {stopRuntimeMonitor();stopRuntimeMonitor();}
});
