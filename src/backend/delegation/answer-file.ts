import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Delegation, Session } from '../../shared/contracts';
import type { WorkerResult } from '../engine-contract';
import { answerListNative, answerReadNative, answerRemoveNative, answerSettledNative, answerTakesNative, answerWriteNative } from '../files-native';
import { redactProviderKeysDeep } from '../provider-accounts';

type Answer = Pick<WorkerResult, 'reply' | 'usage' | 'models' | 'costUsd'>;
type StoredAnswer = Answer & { delegationId: string; key: string; at: string };
export const answerFolder = (directory: string) => join(directory, 'delegation-answers');
const filename = (id: string, key: string) => `${id}.${key}.json`;

/** Store only final answer fields, even if the adapter passed a full worker result. */
export function writeAnswer(directory: string, delegationId: string, key: string, answer: Answer): void {
  try {
    const { reply, usage, models, costUsd } = answer;
    const data = redactProviderKeysDeep({ delegationId, key, at: new Date().toISOString(), reply, usage, models, costUsd });
    const name = filename(delegationId, key);
    answerWriteNative(answerFolder(directory), name, `${name}.${randomUUID()}.tmp`, Buffer.from(JSON.stringify(data)));
  } catch { /* A recovery file failure must not interrupt the worker or its normal save. */ }
}

export function readAnswer(directory: string, delegationId: string, key: string): StoredAnswer | undefined {
  try {
    const data = answerReadNative(answerFolder(directory), filename(delegationId, key));
    if (!data.length) return undefined;
    const answer = JSON.parse(data.toString('utf8')) as StoredAnswer;
    if (answer?.delegationId !== delegationId || answer.key !== key || typeof answer.reply !== 'string') return undefined;
    if (typeof answer.at !== 'string' || Number.isNaN(Date.parse(answer.at))) return undefined;
    const { at, reply, usage, models, costUsd } = answer;
    return { delegationId, key, at, reply, usage, models, costUsd };
  } catch { return undefined; }
}

export function takesAnswer(item: Delegation): boolean {
  const byExit = item.restartNotice === true && (item.status !== 'interrupted' || item.interruption === 'app-exit');
  return answerTakesNative(item.status, byExit, item.result !== undefined, Boolean(item.deliveredTurnId) || item.restartQueued === true);
}

/** Call only after saving the outcome. */
export function removeSettledAnswer(directory: string, id: string, key: string | undefined, status: string): void {
  try {
    if (key && answerSettledNative(status)) answerRemoveNative(answerFolder(directory), filename(id, key));
  } catch { /* Retry at startup. */ }
}

/** A failed boot save leaves the in-memory status ahead of the stored record. Protect those files too. */
export function sweepAnswers(directory: string, sessions: Session[], unsaved: ReadonlySet<string>, recovering: ReadonlySet<string>): void {
  try {
    const path = answerFolder(directory);
    const names = answerListNative(path);
    if (!names.length) return;
    const keep = new Set<string>();
    for (const session of sessions) {
      for (const item of session.delegations ?? []) {
        if (unsaved.has(session.id) || recovering.has(item.id) || !answerSettledNative(item.status)) keep.add(item.id);
      }
    }
    for (const name of names) {
      if ((name.endsWith('.json') || name.endsWith('.tmp')) && !keep.has(name.split('.')[0])) answerRemoveNative(path, name);
    }
  } catch { /* Retry at next startup. */ }
}
