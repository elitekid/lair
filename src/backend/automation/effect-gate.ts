import { randomUUID } from 'node:crypto';
import { logLine } from '../app-log';
import { TASK_READ_LIMITS } from '../../shared/automation-ops';
import type { EffectRow } from '../store-automation';
import type { EffectIntent } from './action-types';

export type { EffectActor } from '../store-automation';

type Effect = Pick<EffectRow, 'actor' | 'action' | 'target' | 'result' | 'effectKey'> & { args?: unknown };
export type EffectRecorder = (effect: Effect) => void;

/** Summarize only predefined fields, excluding free text, commands and secrets. */
function summarize(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  const value = args as Record<string, unknown>;
  const detail: Record<string, unknown> = {};
  for (const key of ['on', 'seconds', 'timeoutSeconds', 'exitCode', 'idleSeconds', 'retryMax', 'retryDelaySeconds', 'aiDailyMax', 'depth', 'maxDepth', 'maxPerRoot', 'maxPerHour', 'rootDepth']) {
    const item = value[key];
    if (typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) detail[key] = item;
  }
  if (typeof value.action === 'string' && ['pause', 'resume', 'run', 'delete', 'seen'].includes(value.action)) detail.action = value.action;
  if (typeof value.repeatKind === 'string' && ['every', 'once', 'daily', 'weekdays', 'weekly', 'hourly', 'github'].includes(value.repeatKind)) detail.repeatKind = value.repeatKind;
  if (typeof value.limit === 'string' && ['depth', 'root', 'hour'].includes(value.limit)) detail.limit = value.limit;
  if (typeof value.hasPrecheck === 'boolean') detail.hasPrecheck = value.hasPrecheck;
  return detail;
}

/** The local runner uses the same summary rules for batch entries. */
export function prepareEffect({ args, ...effect }: Effect, now = Date.now()): EffectRow {
  return { ...effect, id: randomUUID(), at: new Date(now).toISOString(),
    action: effect.action.slice(0, 120), target: effect.target.slice(0, 160).replace(/[\uD800-\uDBFF]$/, ''), detail: summarize(args) };
}

/** Currently log after execution only. Future blocking rules would run here before execution. */
export function createEffectGate(appendEffect: (row: EffectRow) => boolean, now = Date.now): EffectRecorder {
  let reported = false;
  return ({ args, ...effect }) => {
    try {
      appendEffect(prepareEffect({ ...effect, args }, now()));
    } catch {
      if (reported) return;
      reported = true;
      try { logLine('backend', 'Failed to write the effect log.'); } catch { /* Isolate logging failures from callers. */ }
    }
  };
}

/**
 * Record mutations with result 'unknown' before dispatch and update via the returned function.
 * Interrupted updates leave unknown. Log write or update failures once without propagating them.
 */
export function createEffectIntent(appendEffect: (row: EffectRow) => boolean, updateResult: (id: string, result: EffectRow['result'], label?: string) => void, now = Date.now): EffectIntent & { failed(): void } {
  let reported = false;
  const report = (): void => {
    if (reported) return;
    reported = true;
    try { logLine('backend', 'Failed to write the effect log.'); } catch { /* Isolate logging failures from callers. */ }
  };
  const intent: EffectIntent = ({ args, ...effect }) => {
    let id: string | undefined;
    try {
      const row = prepareEffect({ ...effect, result: 'unknown', args }, now());
      if (appendEffect(row)) id = row.id;
    } catch {
      report();
    }
    let settled = false;
    return (result, label) => {
      if (settled || id === undefined) return;
      settled = true;
      if (result === 'unknown') return;
      try { updateResult(id, result, label?.replace(/\s+/g, ' ').trim().slice(0, TASK_READ_LIMITS.label).replace(/[\uD800-\uDBFF]$/, '') || undefined); } catch { report(); }
    };
  };
  // A write made outside this intent reports its failure through the same once-only log line.
  return Object.assign(intent, { failed: report });
}
