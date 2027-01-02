// Only text and metadata used by the Markdown writer cross the native boundary.
import { join } from 'node:path';
import { ENGINE_IDS, LAIR_ORIGIN, RETIRED_ENGINE_IDS, type Delegation, type Session } from '../shared/contracts';
import type { UiLanguage } from '../shared/i18n/core';
import { t as asyncText } from '../shared/i18n/async-question';
import { t as commonText } from '../shared/i18n/common';
import { t as resultText } from '../shared/i18n/result';
import { t as webText } from '../shared/i18n/web';
import { folderBatchNative } from './checkpoint-native';
import { originLabel } from './engine-names';
import { exportTemplates } from './export-text';
import { delegationsOf, queueOf } from './live-copies';
import { processes } from './process-native';

/** Read full archived delegation instructions when available. */
export type DelegationTaskOf = (item: Delegation) => string | undefined;

function labels(language: UiLanguage) {
  const modes = ['research', 'generate', 'command', 'write', 'check'] as const;
  return {
    ...exportTemplates[language],
    ...Object.fromEntries(modes.map(mode => [`mode.${mode}`, resultText.in(language, `result.deleg.mode.${mode}`)])),
    noFolder: commonText.in(language, 'common.noWorkFolder'),
    verified: webText.in(language, 'web.reportVerified'),
    remaining: webText.in(language, 'web.reportRemaining'),
    answerLine: asyncText.in(language, 'asyncQuestion.answerLine', { title: '{title}', answer: '{answer}' }),
  };
}

/** The local calendar minute of a date as epoch milliseconds. Native code formats it without time zone data. */
function localMinute(value: string): number | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes());
}

// Preserve unpaired units, including a filename sliced between surrogate halves.
function decode(bytes: Uint8Array): string {
  if (!bytes.length) throw new Error('Invalid session export projection');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf16le');
}

export function sessionMarkdown(session: Session, now: Date, memories: string[], language: UiLanguage, taskOf?: DelegationTaskOf, home?: string, otherChats: string[] = []): string {
  const engines = Object.fromEntries([...ENGINE_IDS, ...RETIRED_ENGINE_IDS, LAIR_ORIGIN].map(id => [id, originLabel(id, language)]));
  // Only unmapped, unrecognized paths need this comparison, always against their original spelling.
  const paths = session.turns.flatMap(turn => turn.resultFiles?.map(file => file.path) ?? []);
  const inside = home !== undefined && paths.length ? folderBatchNative([join(home, 'attachments')], paths) : undefined;
  let fileIndex = 0;
  const projection = {
    title: session.title, noFolder: session.noFolder, projectPath: session.projectPath, home,
    created: localMinute(session.createdAt), updated: localMinute(session.updatedAt), now: localMinute(now.toISOString()),
    pending: queueOf(session)?.length, memories,
    chats: [session.id, ...otherChats, ...session.turns.flatMap(t => t.copiedFrom ? [t.copiedFrom.sessionId] : [])],
    turns: session.turns.map(t => ({
      created: localMinute(t.createdAt), completed: t.completedAt ? localMinute(t.completedAt) : undefined,
      status: t.status, engine: t.execution?.engine ?? session.engine, model: t.execution?.model,
      handoff: t.handoff && { from: t.handoff.from, chars: t.handoff.chars }, delivery: t.delivery?.delegationIds.length,
      prompt: t.prompt, reply: t.reply, error: t.error,
      attachments: t.attachments?.map(({ mode, name, path }) => ({ mode, name, path })),
      steers: t.steers?.map(s => ({ created: localMinute(s.createdAt), text: s.text,
        attachments: s.attachments?.map(({ mode, path }) => ({ mode, path })) })),
      approvals: t.approvals?.map(a => ({ kind: a.kind, status: a.status, command: a.command,
        questions: a.questions?.map(({ question }) => ({ question, answer: a.answers?.[question] })) })),
      verified: t.report?.verified, remaining: t.report?.remaining,
      changes: t.changes?.map(({ path, kind, added, removed }) => ({ path, kind, added, removed })), dropped: t.changesDropped,
      results: t.resultFiles?.map(({ path, source }) => ({ path, source, inside: inside?.[fileIndex++] === 1 })),
      delegations: delegationsOf(session)?.filter(item => item.turnId === t.id).map(item => ({
        engine: item.engine, model: item.model, mode: item.mode, status: item.status, task: taskOf?.(item) ?? item.task,
      })),
      usage: t.usage && { input: t.usage.inputTokens, output: t.usage.outputTokens },
      compactions: session.compactions?.filter(c => c.afterTurnId === t.id).map(c => ({
        created: localMinute(c.createdAt), trigger: c.trigger, status: c.status,
      })),
    })),
  };
  return decode(processes().sessionMarkdown(JSON.stringify(projection), labels(language), engines));
}

export function sessionExportName(session: Session, now: Date, language: UiLanguage): string {
  return decode(processes().sessionExportName(session.title, localMinute(now.toISOString())!, exportTemplates[language]['exportDoc.fileFallback']));
}
