import { join } from 'node:path';

interface AutomationNative {
  /** First due instant after the given one, or -1. */
  nextDue(kind: string, text: string, number: number, after: number): number;
  /** Layout described before pick_due in native/automation/index.pruv. */
  pickDue(kind: string, text: string, number: number, next: number, now: number, previous: number, last: number, boot: number, window: number, gap: number): number[];
}
const EXPORTS: (keyof AutomationNative)[] = ['nextDue', 'pickDue'];

let loaded: AutomationNative | undefined;
/** Native automation module (native/automation). Throw if missing or incompatible. No TypeScript fallback. */
export function automationNative(): AutomationNative {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `automation-${process.platform}-${process.arch}.node`);
  const api: AutomationNative = require(file);
  if (EXPORTS.some(name => typeof api[name] !== 'function')) throw new Error(`Invalid automation module ${file}`);
  return loaded = api;
}
