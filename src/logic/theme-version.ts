const packageVersion = '00000000000000000000000000003211';
export function themeFileVersion(value: unknown, current: number, format: boolean): number {
  const n = typeof value === 'number' ? value : NaN;
  const slot = Number(format) * 16 + Number(Number.isInteger(n)) * 8 + Number(n > 0) * 4 + Number(n > current) * 2 + Number(n < current);
  return Number(packageVersion[slot]);
}
