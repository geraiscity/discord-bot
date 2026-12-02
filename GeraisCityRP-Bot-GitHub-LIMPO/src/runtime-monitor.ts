import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

const mib = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10;
export function cpuPercent(cpuMicroseconds: number, elapsedMs: number): number | null {
  return elapsedMs > 0 && cpuMicroseconds >= 0 ? Math.round(cpuMicroseconds / (elapsedMs * 1000) * 1000) / 10 : null;
}
export type RuntimeSample = {
  sampledAt: number; rssMiB: number; heapUsedMiB: number; heapTotalMiB: number;
  heapLimitMiB: number; externalMiB: number; cpuPercent: number | null; eventLoopPercent: number | null; uptimeSeconds: number;
};
let sample: RuntimeSample | null = null;
let previousCpu = process.cpuUsage();
let previousTime = performance.now();
let previousLoop = performance.eventLoopUtilization();
let timer: NodeJS.Timeout | null = null;
export function sampleRuntime(): RuntimeSample {
  const now = performance.now(), cpu = process.cpuUsage(), loop = performance.eventLoopUtilization();
  const delta = performance.eventLoopUtilization(loop, previousLoop);
  const elapsed = now - previousTime;
  const mem = process.memoryUsage();
  sample = {
    sampledAt: Date.now(), rssMiB: mib(mem.rss), heapUsedMiB: mib(mem.heapUsed), heapTotalMiB: mib(mem.heapTotal),
    heapLimitMiB: mib(getHeapStatistics().heap_size_limit), externalMiB: mib(mem.external),
    cpuPercent: elapsed >= 1000 ? cpuPercent(cpu.user + cpu.system - previousCpu.user - previousCpu.system, elapsed) : null,
    eventLoopPercent: elapsed >= 1000 ? Math.round(delta.utilization * 1000) / 10 : null,
    uptimeSeconds: Math.floor(process.uptime()),
  };
  previousCpu = cpu; previousTime = now; previousLoop = loop;
  return sample;
}
export function runtimeSample(): RuntimeSample | null { return sample ? {...sample} : null; }
export function startRuntimeMonitor(): void {
  if (timer) return;
  sampleRuntime();
  timer = setInterval(sampleRuntime, 15_000);
  timer.unref();
}
export function stopRuntimeMonitor(): void { if (timer) clearInterval(timer); timer = null; }
