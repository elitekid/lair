// Export every request in one conversation to a single readable Markdown file.
// State in the header that file contents, progress logs, full delegation results, handoff text and compaction summaries are omitted.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { splitReply, visibleReply } from '../logic/reply-blocks';
import { asyncReplyDisplay } from '../shared/async-reply';
import { ENGINE_LABELS, type Approval, type Delegation, type DelegationStatus, type EngineId, type Session, type Turn } from '../shared/contracts';
import { uiLocale, type UiLanguage } from '../shared/i18n/core';
import { originLabel } from './engine-names';
import { recordPath, withinPath } from './path-compare';
import { exportText, type ExportTextKey } from './export-text';
import { t as commonText } from '../shared/i18n/common';
import { t as resultText } from '../shared/i18n/result';
import { t as webText } from '../shared/i18n/web';

const TURN_STATUS: Record<Turn['status'], ExportTextKey> = {
  running: 'exportDoc.turn.running', 'waiting-approval': 'exportDoc.turn.waitingApproval', stopping: 'exportDoc.turn.stopping', completed: 'exportDoc.turn.completed',
  failed: 'exportDoc.turn.failed', interrupted: 'exportDoc.turn.interrupted', unknown: 'exportDoc.turn.unknown',
};
const APPROVAL_STATUS: Record<Approval['status'], ExportTextKey> = {
  pending: 'exportDoc.approval.pending', accepted: 'exportDoc.approval.accepted', declined: 'exportDoc.approval.declined', expired: 'exportDoc.approval.expired',
};
const DELEGATION_STATUS: Record<DelegationStatus, ExportTextKey> = {
  running: 'exportDoc.delegationStatus.running', completed: 'exportDoc.delegationStatus.completed', failed: 'exportDoc.delegationStatus.failed',
  timeout: 'exportDoc.delegationStatus.timeout', stopped: 'exportDoc.delegationStatus.stopped', interrupted: 'exportDoc.delegationStatus.interrupted',
  unknown: 'exportDoc.delegationStatus.unknown',
};
const CHANGE_KIND: Record<string, ExportTextKey> = {
  added: 'exportDoc.change.added', deleted: 'exportDoc.change.deleted', renamed: 'exportDoc.change.renamed', modified: 'exportDoc.change.modified',
};

/** Local machine time in YYYY-MM-DD HH:mm format. */
function time(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function firstLine(text: string | undefined, maximum = 200): string {
  const line = (text ?? '').split('\n').find(item => item.trim())?.trim() ?? '';
  return line.length > maximum ? `${line.slice(0, maximum).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

/** Preserve prompt and reply text verbatim, closing unmatched code fences to protect the next section. */
function block(text: string): string {
  const body = text.trimEnd();
  if (!body.includes('```') && !body.includes('~~~')) return body;
  const fence = /(?:^|\n)[^\S\n]*(?:```|~~~)/g;
  let unclosed = false;
  while (fence.test(body)) unclosed = !unclosed;
  return unclosed ? `${body}\n\`\`\`` : body;
}

function code(text: string): string {
  const value = text.replace(/\n/g, ' ');
  return value.includes('`') ? `\`\` ${value} \`\`` : `\`${value}\``;
}

function engineName(engine: EngineId | undefined, language: UiLanguage): string {
  return engine ? originLabel(engine, language) : '';
}

function approvalLines(approval: Approval, language: UiLanguage): string[] {
  const status = exportText.in(language, APPROVAL_STATUS[approval.status]);
  if (approval.kind === 'question') {
    return (approval.questions ?? []).map(question => {
      const answer = approval.answers?.[question.question];
      const result = answer ?? exportText.in(language, approval.status === 'declined' ? 'exportDoc.answer.declined' : approval.status === 'pending' ? 'exportDoc.answer.pending' : 'exportDoc.answer.ended');
      return exportText.in(language, 'exportDoc.question', { question: firstLine(question.question, 300), answer: firstLine(result, 500) });
    });
  }
  const what = exportText.in(language, approval.kind === 'command' ? 'exportDoc.approvalKind.command' : 'exportDoc.approvalKind.change');
  return [`- ${what} ${status}${approval.command ? `: ${code(firstLine(approval.command, 300))}` : ''}`];
}

/** Read full archived delegation instructions. Without a reader use the recorded task, which may be a preview. */
export type DelegationTaskOf = (item: Delegation) => string | undefined;

/** Where each stored copy of this conversation is now, by the path records and replies name it with. */
function storedCopies(session: Session, home: string | undefined): Map<string, string> {
  const copies = new Map<string, string>();
  for (const turn of session.turns) for (const file of [...(turn.attachments ?? []), ...(turn.steers ?? []).flatMap(steer => steer.attachments ?? [])]) {
    if (file.mode !== 'copy') continue;
    const now = recordPath(file, home);
    copies.set(file.path, now).set(now, now);
  }
  return copies;
}

function turnSection(session: Session, turn: Turn, index: number, language: UiLanguage, copies: ReadonlyMap<string, string>, home: string | undefined, chats: ReadonlySet<string>, taskOf?: DelegationTaskOf): string[] {
  const lines: string[] = [];
  const locale = uiLocale(language);
  const engine = engineName(turn.execution?.engine ?? session.engine, language);
  const model = turn.execution?.model;
  lines.push(`${exportText.in(language, 'exportDoc.request', { n: index + 1, time: time(turn.createdAt) })}${engine ? ` · ${engine}${model ? ` ${model}` : ''}` : ''}`, '');
  if (turn.handoff) lines.push(exportText.in(language, 'exportDoc.handoff', { engines: turn.handoff.from.map(id => originLabel(id, language)).join('·'), chars: turn.handoff.chars.toLocaleString(locale) }), '');
  if (turn.delivery) lines.push(exportText.in(language, 'exportDoc.delivery', { count: turn.delivery.delegationIds.length }), '');
  if (turn.prompt.trim()) lines.push(block(asyncReplyDisplay(turn.prompt, language)), '');
  if (turn.attachments?.length) {
    lines.push(exportText.in(language, 'exportDoc.attachments'));
    for (const file of turn.attachments) {
      const path = copies.get(file.path) ?? file.path, copy = file.mode === 'copy' ? exportText.in(language, 'exportDoc.attachmentCopy') : '';
      // A stored copy can be away, as in an archived conversation. Do not name a path that holds no file.
      lines.push(file.mode === 'copy' && !existsSync(path) ? `- ${file.name}${copy}` : `- ${file.name} (${code(path)}${copy})`);
    }
    lines.push('');
  }
  if (turn.steers?.length) {
    lines.push(exportText.in(language, 'exportDoc.steers'));
    for (const steer of turn.steers) lines.push(`- ${time(steer.createdAt)} · ${firstLine(asyncReplyDisplay(steer.text, language), 2000)}`);
    lines.push('');
  }
  const decisions = (turn.approvals ?? []).flatMap(approval => approvalLines(approval, language));
  if (decisions.length) lines.push(exportText.in(language, 'exportDoc.approvals'), ...decisions, '');
  const status = exportText.in(language, TURN_STATUS[turn.status]);
  lines.push(`${exportText.in(language, 'exportDoc.reply', { status })}${turn.completedAt ? ` · ${time(turn.completedAt)}` : ''}`, '');
  // Hide delimited blocks in streaming replies as in the UI to prevent leaking shared memory candidates into exports.
  const streaming = turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping';
  const reply = streaming ? visibleReply(turn.reply, true)
    : turn.reply.includes('<<<') ? splitReply(turn.reply).body : turn.reply;
  if (reply.trim()) lines.push(block(reply), '');
  if (turn.error) lines.push(`> ${exportText.in(language, turn.status === 'interrupted' ? 'exportDoc.reason.interrupted' : turn.status === 'unknown' ? 'exportDoc.reason.unknown' : 'exportDoc.reason.failed')}: ${firstLine(turn.error, 1000)}`, '');
  const report = turn.report;
  if (report && (report.verified?.length || report.unverified?.length || report.remaining?.length)) {
    lines.push(exportText.in(language, 'exportDoc.report'));
    for (const [label, items] of [['web.reportVerified', report.verified], ['web.reportUnverified', report.unverified], ['web.reportRemaining', report.remaining]] as const) {
      for (const item of items ?? []) lines.push(`- ${webText.in(language, label)}: ${firstLine(item, 1000)}`);
    }
    lines.push('');
  }
  const changed = new Set((turn.changes ?? []).map(change => change.path));
  if (turn.changes?.length) {
    lines.push(exportText.in(language, 'exportDoc.changes'));
    for (const change of turn.changes) {
      const kind = CHANGE_KIND[change.kind];
      lines.push(`- ${code(change.path)} · ${kind ? exportText.in(language, kind) : change.kind} (+${change.added} −${change.removed})`);
    }
    if (turn.changesDropped) lines.push(exportText.in(language, 'exportDoc.changesMore', { count: turn.changesDropped }));
    lines.push('');
  }
  // A reply can name a stored file too: a copy of any chat or a scene sheet. List it where it is now, and leave it out when no file is there.
  // It is attachments/<chat>/<folder>/<name> under whichever data folder wrote it, and the chat ID in the records tells it from a folder of
  // the user's with the same name. A backup has that shape too, so a path that holds a file stays as named. A file of a chat no record names
  // is known only below the current data folder.
  const mentioned = (turn.resultFiles ?? []).filter(file => !changed.has(file.path)).flatMap(file => {
    const [top, chat] = file.path.split(/[\\/]/).slice(-4);
    const known = top === 'attachments' && chats.has(chat!);
    const now = copies.get(file.path);
    const path = now ?? (known && !existsSync(file.path) ? recordPath({ mode: 'copy', path: file.path }, home) : file.path);
    const stored = now !== undefined || known || (home !== undefined && withinPath(join(home, 'attachments'), path));
    return stored && !existsSync(path) ? [] : [{ ...file, path }];
  });
  if (mentioned.length) {
    lines.push(exportText.in(language, 'exportDoc.results'));
    for (const file of mentioned) lines.push(`- ${code(file.path)}${file.source === 'changed' ? exportText.in(language, 'exportDoc.resultChanged') : ''}`);
    lines.push('');
  }
  const delegations = (session.delegations ?? []).filter(item => item.turnId === turn.id);
  if (delegations.length) {
    lines.push(exportText.in(language, 'exportDoc.delegations'));
    for (const item of delegations) {
      const mode = resultText.in(language, `result.deleg.mode.${item.mode}`);
      lines.push(`- ${engineName(item.engine, language)} ${item.model} · ${mode} · ${exportText.in(language, DELEGATION_STATUS[item.status])}: ${firstLine(taskOf?.(item) ?? item.task, 300)}`);
    }
    lines.push('');
  }
  if (turn.usage) lines.push(exportText.in(language, 'exportDoc.usage', { input: turn.usage.inputTokens.toLocaleString(locale), output: turn.usage.outputTokens.toLocaleString(locale) }), '');
  for (const item of (session.compactions ?? []).filter(compaction => compaction.afterTurnId === turn.id)) {
    const statusKey = TURN_STATUS[item.status as Turn['status']];
    lines.push(exportText.in(language, 'exportDoc.compaction', {
      time: time(item.createdAt),
      trigger: exportText.in(language, item.trigger === 'auto' ? 'exportDoc.trigger.auto' : 'exportDoc.trigger.manual'),
      status: statusKey ? exportText.in(language, statusKey) : item.status,
    }), '');
  }
  return lines;
}

/** Single-conversation Markdown. now is export time. Append a final section only for existing conversation-scoped memories. language selects fixed document text. */
export function sessionMarkdown(session: Session, now: Date, memories: string[], language: UiLanguage, taskOf?: DelegationTaskOf, home?: string, otherChats: string[] = []): string {
  const pending = (session.queue ?? []).length;
  const lines = [
    `# ${firstLine(session.title, 300) || exportText.in(language, 'exportDoc.untitled')}`, '',
    // For folderless conversations indicate no workspace instead of exposing the internal neutral folder path.
    session.noFolder ? `- ${commonText.in(language, 'common.noWorkFolder')}` : exportText.in(language, 'exportDoc.head.folder', { path: code(session.projectPath) }),
    exportText.in(language, 'exportDoc.head.times', { created: time(session.createdAt), updated: time(session.updatedAt), count: session.turns.length.toLocaleString(uiLocale(language)) }),
    exportText.in(language, 'exportDoc.head.exported', { time: time(now.toISOString()) }),
    exportText.in(language, 'exportDoc.head.included'),
    exportText.in(language, 'exportDoc.head.excluded', { pending: pending ? exportText.in(language, 'exportDoc.head.pending', { count: pending }) : '' }),
    '',
  ];
  const copies = storedCopies(session, home);
  // A branch still names the files of its source, even a deleted one.
  const chats = new Set([session.id, ...otherChats, ...session.turns.flatMap(turn => turn.copiedFrom ? [turn.copiedFrom.sessionId] : [])]);
  session.turns.forEach((turn, index) => lines.push('---', '', ...turnSection(session, turn, index, language, copies, home, chats, taskOf)));
  if (memories.length) lines.push('---', '', exportText.in(language, 'exportDoc.memories'), '', ...memories.map(text => `- ${firstLine(text, 1000)}`), '');
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Default save name uses up to 40 title characters followed by -date.md. Replace invalid filename characters. */
export function sessionExportName(session: Session, now: Date, language: UiLanguage): string {
  const title = (session.title.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 40).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim() || exportText.in(language, 'exportDoc.fileFallback');
  return `${title}-${time(now.toISOString()).slice(0, 10)}.md`;
}
