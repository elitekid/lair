// Cache sysctl failures for 20 seconds too. Subtract subsequent ioreg runtime from the expiry time.
let memory = { refresh: false, cached: -1 };
let macReadAt = -Infinity;

export function macMemoryQuery() {
  return performance.now() - macReadAt >= 20_000 ? { refresh: true, cached: memory.cached } : memory;
}

export function rememberMacMemory(percent: number, elapsed: number): void {
  memory = { refresh: false, cached: percent };
  macReadAt = performance.now() - elapsed;
}
