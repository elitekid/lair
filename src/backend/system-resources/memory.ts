// Cache sysctl failures for 20 seconds too. Subtract subsequent ioreg runtime from the expiry time.
let cached = -1;
let macReadAt = -Infinity;

export function macMemoryQuery() {
  return { elapsed: performance.now() - macReadAt, cached };
}

export function rememberMacMemory(percent: number, elapsed: number): void {
  cached = percent;
  macReadAt = performance.now() - elapsed;
}
