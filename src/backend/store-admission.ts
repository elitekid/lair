import type { QueuedRequest, Session, Turn } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { order } from './store-settlement';
import { runningTarget, steerTurnOrder } from './store-steer';
import { applyAdmissionQueue, removePendingRecovery } from './queue-state';
import { queueOf, recoveryOf } from './live-copies';
import { setRecoveryEnd, setSteers } from './turn-state';
import type { TurnStartSpec } from './turn-start-types';

export type Admission =
  | { kind: 'run'; spec: TurnStartSpec; fallback?: QueuedRequest['budget'] }
  | { kind: 'wait' | 'batch'; spec: TurnStartSpec; fallback?: QueuedRequest['budget'];
      waiting: NonNullable<QueuedRequest['waitingFor']>; switches: number[];
      legacy: string; failed: string; failedI18n: WireText }
  | { kind: 'drop' | 'hold'; id: string; reason?: string; i18n?: WireText }
  | { kind: 'follow'; spec: TurnStartSpec; now: string; target?: Turn; files: boolean; currentTurnId?: string }
  | { kind: 'repeat'; spec: TurnStartSpec; currentTurnId?: string;
      prior?: { text: string; attachmentIds: string[] }; queued?: QueuedRequest };

export interface AdmissionChanges {
  changed: boolean; keepOnError: boolean; replaceQueue: boolean; from: number[];
  edits: { index: number; fields: { name: string; value: string }[] }[];
  item: string; steer: string; updated: string; filterFiles: boolean; pending: number[];
  recoveryEnd: 'cancelled' | ''; receipt: 'queued' | 'accepted' | ''; execution: string;
}

function json(value: unknown): string { return JSON.stringify(value) ?? ''; }

export function admissionInput(session: Session, command: Admission) {
  const folder = 'waiting' in command ? command : undefined;
  const wake = 'id' in command ? command : undefined;
  const spec = 'spec' in command ? command.spec : undefined;
  const incoming = command.kind === 'batch' ? undefined : spec;
  const follow = command.kind === 'follow' ? command : undefined;
  const repeat = command.kind === 'repeat' ? command : undefined;
  const target = follow?.target;
  const recovery = folder && recoveryOf(session);
  const choice = spec?.startChoice;
  const receipt = command.kind === 'wait' || follow ? incoming?.receiptRef : undefined;
  const pending = follow || command.kind === 'wait' ? session.pendingAttachments : undefined;
  return {
    kind: command.kind, session: session.id, id: spec?.id ?? wake!.id, now: follow?.now ?? new Date().toISOString(),
    prior: json(repeat?.prior?.text), priorFiles: json(repeat?.prior?.attachmentIds),
    queued: json(repeat?.queued?.text), queuedFiles: repeat?.queued ? json((repeat.queued.attachments ?? []).map(file => file.id)) : '',
    selected: repeat?.queued || repeat?.prior ? json(repeat.spec.attachments.map(file => file.id)) : '',
    request: {
      text: json(incoming?.text), attachments: incoming?.attachments.length ? json(incoming.attachments) : '',
      files: incoming?.attachments.map(file => file.id) ?? [], sender: json(incoming?.sentFrom),
      source: json(incoming?.requestSource), budget: json(incoming?.budget), fallback: 'fallback' in command ? json(command.fallback) : '',
      size: json(incoming?.budgetSize), execution: json(incoming?.execution), choice: json(choice), choiceOrder: order(choice ?? {}),
      approval: json(incoming?.originApproval), omit: !!incoming?.omitMissingFolders, quiet: !!incoming?.noParentReport,
      parent: !!incoming?.parentReport, ai: !!incoming?.aiWritten, topic: incoming?.settingsTopic ? json(incoming.settingsTopic) : '',
    },
    queue: (queueOf(session) ?? []).map(item => ({
      id: item.id, state: item.state, heldFor: recovery ? json(item.heldFor) : '',
      key: recovery ? item.heldReasonI18n?.key ?? '' : '', reason: recovery ? item.heldReason ?? '' : '',
      choice: choice && folder ? json(item.startChoice) : '', order: folder || wake ? order(item) : [],
    })),
    pending: (pending ?? []).map(file => file.id), batch: spec?.fromQueue?.map(item => item.id) ?? [],
    waiting: json(folder?.waiting), switches: folder?.switches ?? [], reason: json(wake?.reason), i18n: json(wake?.i18n),
    recovery: !!recovery, origin: json(recovery?.next.origin), stale: recovery?.turnId ?? '',
    legacy: folder?.legacy ?? '', failed: json(folder?.failed), failedI18n: json(folder?.failedI18n),
    available: !!target, files: !!follow?.files, run: runningTarget(target), turn: target?.id ?? '',
    position: target ? session.turns.indexOf(target) : -1, turnOrder: target ? steerTurnOrder(target) : [],
    headOrder: [] as string[], receipt: !!receipt, host: receipt?.hostId ?? '', receiptId: receipt?.requestId ?? '',
    acceptedAt: '', revision: '', last: 'null', removed: false, archived: false,
  };
}

interface AdmissionNative {
  swAdmission(db: SessionDb, input: ReturnType<typeof admissionInput>, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: AdmissionChanges; conflict: boolean };
}
export const admissionNative = () => storeNative<AdmissionNative>();

export function publishAdmission(session: Session, command: Admission, changes: AdmissionChanges) {
  if (!changes.changed) return { changed: false, cancelled: false, steer: undefined };
  const item: QueuedRequest | undefined = changes.item ? JSON.parse(changes.item) : undefined;
  const folder = command.kind === 'wait' || command.kind === 'batch';
  if (changes.replaceQueue) applyAdmissionQueue(session, changes, item, folder || changes.keepOnError);
  if (changes.filterFiles) session.pendingAttachments = changes.pending.map(index => session.pendingAttachments![index]);
  if (folder) session.pendingAttachments = structuredClone(session.pendingAttachments);
  if (changes.updated) session.updatedAt = changes.updated;
  if (changes.recoveryEnd) {
    const turn = session.turns.find(entry => entry.id === recoveryOf(session)?.turnId);
    if (turn) setRecoveryEnd(turn, changes.recoveryEnd);
    removePendingRecovery(session);
  }
  if (changes.steer && command.kind === 'follow') {
    const turn = command.target!;
    setSteers(turn, [...structuredClone(turn.steers ?? []), JSON.parse(changes.steer)]);
  }
  return { changed: changes.changed, cancelled: !!changes.recoveryEnd, steer: changes.steer ? item : undefined };
}
