/**
 * Phone notifications via Expo push. The basic payload carries only the kind and target ID.
 * - Skip disabled devices, globally disabled notifications and devices with an open event connection and a ping within 30 seconds.
 * - Defer per device for 120 seconds while the phone app is active or 2 hours when the active PC shows the alert. Recheck pending items on disconnect, PC inactivity or settings changes.
 * - Remove tokens reported unregistered by Expo tickets or receipts. The phone learns notification status at handshake.
 * Keep frequently refreshed tokens outside the registry in remote/push.json (mode 600). Refresh on each handshake.
 */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as v from 'valibot';
import type { AttentionEvent, AttentionItem } from '../shared/contracts';
import { PUSH_LANGUAGES, PushPrefs, type PROGRESS_STATES } from './phone-contract';
import type { RegistryAuthContext } from './shared';
import { wire, wireLocal } from '../shared/i18n/wire';

type Json = Record<string, unknown>;
type PushLanguage = (typeof PUSH_LANGUAGES)[number];

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPT_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const BODY: Record<string, string> = {
  approval: '승인이 필요합니다', question: '질문에 답해 주세요', failed: '요청이 실패했습니다', unknown: '결과를 확인해 주세요', result: '답변이 끝났습니다',
  held: '대기 요청이 멈췄습니다', delegation: '위임이 명령 승인을 기다립니다', ended: '터미널이 종료되었습니다',
  budget: /* i18n-keep: Fixed text for legacy phones without a language. Localize via wireRemote.push.budget. */ '예산 한도에 도달했습니다',
};
/** Send check notifications only for failures and only to phones that supplied prefs. */
const CHECKS_BODY = '검사가 실패했습니다';
type CheckOutcome = 'pass' | 'fail';
/** Wire keys by kind for the phone's language. Use other for kinds missing from BODY. */
const BODY_KEYS = {
  approval: 'wireRemote.push.approval', question: 'wireRemote.push.question', failed: 'wireRemote.push.failed', unknown: 'wireRemote.push.unknown',
  result: 'wireRemote.push.result', held: 'wireRemote.push.held', delegation: 'wireRemote.push.delegationApproval', ended: 'wireRemote.push.ended',
  budget: 'wireRemote.push.budget',
} as const;
const URGENT = new Set(['approval', 'question']);
/**
 * Retain attention items skipped due to a live connection longer than the gateway watchdog's 75-second timeout
 * after the last ping, so silent disconnects can trigger retries.
 */
const SKIPPED_MS = 120_000;
const RESEND_KINDS = new Set(['approval', 'question', 'failed', 'unknown', 'budget']);
/** Send immediately without PC deferral or queueing when the source cannot confirm pending status. */
const NO_DEFER = new Set(['checks']);
/** Retry interval after a pending status lookup fails. */
const RETRY_MS = 30_000;
/** Expiry for alerts deferred because the active PC displayed them. */
const PC_DEFER_MS = 2 * 60 * 60_000;
/** Allow 50 events each for act and issue. Keep one done per session for up to 50 sessions. */
const ACT_MAX = 50;
const DONE_MAX = 50;
type Reason = 'phone' | 'pc';
/** Minimum interval between progress reads and sends per session. Also poll at this interval for completion. */
const PROGRESS_MIN_MS = 15_000;
type ProgressState = (typeof PROGRESS_STATES)[number];
/** Map turn states to progress. Unlisted states including idle mean no active turn. Awaiting approval and stopping still count as active. */
const PROGRESS_STATE: Readonly<Record<string, ProgressState>> = {
  running: 'running', 'waiting-approval': 'running', stopping: 'running', completed: 'done', failed: 'failed', unknown: 'failed', interrupted: 'stopped',
};
/** Fields from the last remote-open turn used for progress pushes. */
export interface ProgressTurn { id: string; status: string; createdAt: string; completedAt?: string; activity?: Array<{ title: string; titleI18n?: unknown; status: string }>; activityDropped?: number }
/** Main process PC status. Treat unavailable status (null) as inactive. */
export interface PcState { windowInFront: boolean; locked: boolean; idleSeconds: number; observedAt: number }

/** Notification groups for required action (act), problems (issue) and completion (done). */
export type PushGroup = 'act' | 'issue' | 'done';
export function groupOf(kind: string): PushGroup {
  if (kind === 'approval' || kind === 'question' || kind === 'delegation') return 'act';
  if (kind === 'result' || kind === 'ended') return 'done';
  return 'issue';
}

/** Limit a single line to 80 characters, returning an empty string for empty input. */
function clip(text: string): string { return [...text.trim()].slice(0, 80).join(''); }

/**
 * Take the first text line (80 characters) after stripping Markdown markers and fenced code, including unclosed fences through EOF.
 * Return an empty string if no text remains. This does not redact sensitive information.
 */
export function replyLine(text: string | undefined): string {
  if (!text) return '';
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const line = raw
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(?:#{1,6}\s+|>+\s*|[-*+]\s+|\d+[.)]\s+)+/, '')
      .replace(/[`*~|]+|_{2,}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/[\p{L}\p{N}]/u.test(line)) return clip(line);
  }
  return '';
}

/** First 80 characters of the first request error line, or an empty string. */
export function errorLine(text: string | undefined): string {
  for (const raw of (text ?? '').split(/\r?\n/)) { const line = raw.trim(); if (line) return clip(line); }
  return '';
}

/** Replace done notifications per session via Android tag and iOS collapseId. Hash long session IDs to fit the 64-byte collapseId limit. */
export function doneKey(hostId: string, sessionId: string, suffix: 'done' | 'checks' = 'done'): string {
  const head = `lair:${hostId.slice(0, 8)}:`;
  const full = `${head}${sessionId}:${suffix}`;
  return Buffer.byteLength(full, 'utf8') <= 64 ? full : `${head}${createHash('sha256').update(sessionId).digest('hex').slice(0, 16)}:${suffix}`;
}

/**
 * Filter by kind and scope only for phones with prefs. participated indicates whether this device participated in the session.
 * Exclude approvals and questions only on explicit opt-out via prefs.approvals or questions. Always allow delegation command approvals.
 */
export function passesPrefs(kind: string, prefs: PushPrefs, participated: boolean): boolean {
  if (kind === 'approval' && prefs.approvals === false) return false;
  if (kind === 'question' && prefs.questions === false) return false;
  if (kind === 'checks') return prefs.issues;
  if ((kind === 'failed' || kind === 'unknown' || kind === 'budget') && !prefs.issues) return false;
  if ((kind === 'held' || kind === 'ended') && !prefs.minor) return false;
  if (kind === 'result') return prefs.result === 'all' || (prefs.result === 'participated' && participated);
  return true;
}

/** Use the check failure key for checks only with prefs. Other kinds missing from BODY use other. */
function bodyKey(kind: string, hasPrefs: boolean) {
  if (kind === 'checks' && hasPrefs) return 'wireRemote.push.checksFail';
  return BODY[kind] ? BODY_KEYS[kind as keyof typeof BODY_KEYS] : 'wireRemote.push.other';
}

export interface BuildInput {
  token: string;
  hostId: string;
  kind: string;
  target: PushTarget | Record<string, never>;
  /** Session title. */
  title: string;
  includeTitle: boolean;
  /** If absent, preserve byte-identical messages for legacy phones. */
  prefs?: PushPrefs;
  eventId?: string;
  /** Check outcome for checks events. Assume failure if absent. */
  outcome?: CheckOutcome;
  /** Preview the first reply line for result or error line for failed. Fall back to the kind label. */
  line?: string;
  /** Phone language. Preserve the Korean text when absent. */
  language?: PushLanguage;
}

/**
 * Build one Expo message. Without prefs, use only includeTitle and the default channel, omitting tag and eventId. Only approvals and questions get high priority.
 * With prefs, apply group-specific tag and collapseId (done only), threadId, channel, priority, sound, interruptionLevel and content level.
 */
export function buildPushMessage(input: BuildInput): Json {
  const { token, hostId, kind, target, title, prefs } = input;
  const koBody = kind === 'checks' && prefs ? CHECKS_BODY : BODY[kind] ?? '확인할 일이 있습니다';
  const body = input.language ? wireLocal(wire(bodyKey(kind, prefs !== undefined)), koBody, input.language) : koBody;
  if (!prefs) {
    // Omit checksNumber to keep legacy messages byte-identical.
    const { checksNumber: _checksNumber, ...oldTarget } = target as PushTarget;
    const data = { v: 1, pc: hostId, kind, target: oldTarget };
    return { to: token, title: input.includeTitle && title ? title.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : 'Lair', body, data, sound: 'default', channelId: 'default',
      priority: URGENT.has(kind) ? 'high' : 'default' };
  }
  const group = groupOf(kind);
  const sessionId = (target as PushTarget).sessionId;
  const data = { v: 1, pc: hostId, ...(input.eventId ? { eventId: input.eventId } : {}), kind, ...(kind === 'checks' && input.outcome ? { outcome: input.outcome } : {}), target };
  const shownTitle = prefs.content === 'kind' ? 'Lair' : clip(title.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')) || 'Lair';
  const shownBody = prefs.content === 'preview' && input.line ? input.line : body;
  const channelId = prefs.channels === 1 ? (group === 'act' ? 'lair-urgent' : group === 'issue' ? 'lair-issue' : 'lair-done') : 'default';
  const key = group === 'done' && sessionId ? doneKey(hostId, sessionId, kind === 'checks' ? 'checks' : 'done') : undefined;
  return { to: token, title: shownTitle, body: shownBody, data, ...(group === 'done' ? {} : { sound: 'default' }), channelId,
    priority: group === 'done' ? 'normal' : 'high', interruptionLevel: group === 'done' ? 'passive' : 'active', threadId: hostId,
    ...(key ? { tag: key, collapseId: key } : {}) };
}

export interface ProgressInput { token: string; hostId: string; sessionId: string; turnId: string; state: ProgressState; startedAt: string; updatedAt: string; steps?: number; step?: string }
/**
 * Build a high-priority, data-only ProgressPushData message without title or body.
 * Omit iOS _contentAvailable because Live Activity is unsupported.
 */
export function buildProgressMessage(input: ProgressInput): Json {
  const data = { kind: 'progress', hostId: input.hostId, sessionId: input.sessionId, turnId: input.turnId, state: input.state, startedAt: input.startedAt, updatedAt: input.updatedAt,
    ...(input.steps !== undefined ? { steps: input.steps } : {}), ...(input.step ? { step: input.step } : {}) };
  return { to: input.token, data, priority: 'high' };
}

/** Derive progress from the last turn or return null for unknown states. step is the one-line title of the running or last activity. */
function progressOf(turn: ProgressTurn): { turnId: string; state: ProgressState; startedAt: string; updatedAt: string; steps?: number; step?: string; stepI18n?: unknown } | null {
  const state = PROGRESS_STATE[turn.status];
  if (!state) return null;
  const list = turn.activity;
  let current = list?.[list.length - 1];
  for (let at = (list?.length ?? 0) - 1; at >= 0; at--) if (list![at]!.status === 'running') { current = list![at]; break; }
  const now = new Date().toISOString();
  return { turnId: turn.id, state, startedAt: turn.createdAt, updatedAt: state === 'running' ? now : turn.completedAt ?? now,
    ...(list ? { steps: list.length + (turn.activityDropped ?? 0) } : {}), ...(current?.title ? { step: current.title, stepI18n: current.titleI18n } : {}) };
}

export interface PushTarget { sessionId: string; turnId?: string; queueItemId?: string; approvalId?: string; delegationId?: string; terminal?: boolean; checksNumber?: number }
/** Preserve the phone's security preference even though security alerts are no longer sent. */
interface Entry { deviceId: string; keyHash: string; token: string | null; includeTitle: boolean; security?: boolean; prefs?: PushPrefs; language?: PushLanguage; updatedAt: string; revision: number }

/** Retain only the device binding (deviceId, keyHash, registryEpoch) for deferred alerts. Use the current token revision at send time. */
interface Deferred { at: number; deadline: number; reason: Reason; kind: string; target: PushTarget; stateAt?: string; title: string; eventId: string;
  deviceId: string; keyHash: string; registryEpoch: number; auto?: true }
interface DeferredBox { acts: Deferred[]; done: Map<string, Deferred> }
type Verdict = { action: 'send' } | { action: 'drop' } | { action: 'defer'; reason: Reason; ms: number; awayMinutes?: number; idleSeconds?: number };
interface TicketCapture { id: string; deviceId: string; token: string; keyHash: string; tokenRevision: number; registryEpoch: number }
/** filter rechecks kind and scope against current prefs after reading content. blocked reports revision mismatches. */
interface SendOptions { outcome?: CheckOutcome; filter?: boolean; blocked?: { value: boolean }; auto?: true;
  /** Optional per-device progress builder. Skip devices returning null. Reuse registry checks, revision checks, tickets and receipts. */
  build?: (entry: Entry, token: string) => Json | null }
interface SendExpected { epoch: number; deviceId: string; keyHash: string; tokenRevision: number; requireNoActive?: boolean }

export interface PushHost {
  log(line: string): void;
  dataDir(): string;
  hostId(): string;
  enabled(): boolean;
  /** Current registry generation for in-flight checks only. */
  registryEpoch(): number;
  /** True during registry recreation. */
  registryReset(): boolean;
  /** Currently registered, unrevoked phone IDs. */
  phones(): string[];
  /** Skip notifications for devices with live event connections. */
  activeDevices(): Set<string>;
  /** Current attention items for checking what remains on disconnect. */
  attention(): Promise<AttentionItem[]>;
  /** Validate registry context against the current registry. */
  assertRegistryContext(ctx: RegistryAuthContext): void;
  /** Current device key and revocation status. */
  deviceBinding(deviceId: string): { keyHash: string; revoked: boolean } | null;
  /** Query the main process for window, lock and input state. Return null on failure or after one second. */
  pcState(): Promise<PcState | null>;
  /** Check the backend source for pending status. Return null on read failure and pending false for missing sources. */
  pending(target: PushTarget & { stateAt?: string }, kind: string): Promise<{ pending: boolean; stateAt?: string } | null>;
  /** Reply and error text for turn previews, or null on read failure. */
  turnText(sessionId: string, turnId: string): Promise<{ reply?: string; error?: string; errorI18n?: unknown } | null>;
  /** Use one remote-open read of the last turn for progress status and delivery. A missing session yields null session. Read failures throw. */
  progressOpen(sessionId: string): Promise<{ state: { session: { turns: ProgressTurn[] } | null } }>;
}

/** Treat malformed prefs as absent for legacy compatibility. */
function cleanPrefs(raw: unknown): PushPrefs | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = v.safeParse(PushPrefs, raw);
  return parsed.success ? parsed.output : undefined;
}

/** Accept only ko and en. Treat other languages as absent as on legacy phones. */
function cleanLanguage(raw: unknown): PushLanguage | undefined {
  return (PUSH_LANGUAGES as readonly unknown[]).includes(raw) ? raw as PushLanguage : undefined;
}

export function createPush(host: PushHost) {
  let entries: Record<string, Entry> = {};
  let loading: Promise<void> | null = null;
  let writing: Promise<void> = Promise.resolve();
  /** In-memory deferred lists per device. They may reset on restart. */
  const deferred = new Map<string, DeferredBox>();
  /** Away timers for PC deferrals fire at last input plus awayMinutes. */
  const idleTimers = new Map<string, NodeJS.Timeout>();
  /** Retry timer for failed pending status checks. */
  const retryTimers = new Map<string, NodeJS.Timeout>();
  /** Serialize rechecks per device. */
  const chains = new Map<string, Promise<void>>();
  /**
   * progressDevices contains devices with tokens and prefs.progress enabled. It is null before loading. progress() skips work when none qualify.
   * Clear per-session tracking and timers on completion, revocation, session deletion or shutdown (clearDeferred).
   */
  let progressDevices: Set<string> | null = null;
  interface ProgressTrack { timer: NodeJS.Timeout | null; busy: boolean; running: boolean; failures: number; sent: Map<string, number> }
  const progressTracks = new Map<string, ProgressTrack>();
  /** Keep last read and send times for 15 seconds after tracking ends to suppress repeat reads for completed sessions. */
  const progressLast = new Map<string, number>();

  const path = () => join(host.dataDir(), 'remote', 'push.json');
  /** Set while the file exists but cannot be read. Saves are refused and the next load reads again. */
  let readError: Error | null = null;
  /** Read the file once. Concurrent mutations wait for that read to avoid losing updates to a late load. */
  function load(): Promise<void> {
    loading ??= readFile(path(), 'utf8').then(text => JSON.parse(text) as Record<string, Entry>, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return {};
      readError = error;
      loading = null;
      return undefined;
    }).catch(() => ({})).then(value => {
        if (value === undefined) return;
        readError = null;
        entries = {};
        for (const [deviceId, raw] of Object.entries(value)) {
          const keyHash = typeof raw.keyHash === 'string' ? raw.keyHash
            : typeof (raw as { registryEpoch?: unknown }).registryEpoch === 'number' ? '' : '';
          entries[deviceId] = {
            deviceId,
            keyHash,
            token: raw.token ?? null,
            includeTitle: raw.includeTitle === true,
            ...(raw.security ? { security: true } : {}),
            ...(cleanPrefs((raw as { prefs?: unknown }).prefs) ? { prefs: cleanPrefs((raw as { prefs?: unknown }).prefs) } : {}),
            ...(cleanLanguage((raw as { language?: unknown }).language) ? { language: cleanLanguage((raw as { language?: unknown }).language) } : {}),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
            revision: typeof raw.revision === 'number' ? raw.revision : 0,
          };
        }
        syncProgress();
      });
    return loading;
  }
  function save(): Promise<void> {
    writing = writing.then(async () => {
      if (readError) throw readError;
      await mkdir(join(host.dataDir(), 'remote'), { recursive: true, mode: 0o700 });
      const temp = `${path()}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
      await rename(temp, path());
    }).catch(error => host.log(`알림 주소를 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
    return writing;
  }

  function tokenRevisionOf(deviceId: string): number {
    return entries[deviceId]?.revision ?? 0;
  }

  function bindingMatches(deviceId: string, keyHash: string): boolean {
    const binding = host.deviceBinding(deviceId);
    return Boolean(binding && !binding.revoked && binding.keyHash === keyHash);
  }

  function verifyCtx(ctx: RegistryAuthContext): void {
    if (host.registryReset()) throw new Error('registry-reset');
    host.assertRegistryContext(ctx);
  }

  /** Clear stored prefs for legacy phones that omit them. Bump the token revision on preference changes too. */
  async function set(deviceId: string, keyHash: string, token: string | null, includeTitle: boolean, security: boolean, ctx: RegistryAuthContext, rawPrefs?: unknown, rawLanguage?: unknown): Promise<void> {
    verifyCtx(ctx);
    await load();
    verifyCtx(ctx);
    // Refuse instead of answering success for a change that would be dropped by the next successful read.
    if (readError) throw readError;
    const clean = typeof token === 'string' && token.length > 0 && token.length <= 400 ? token : null;
    const prefs = cleanPrefs(rawPrefs);
    const language = cleanLanguage(rawLanguage);
    const previous = entries[deviceId];
    const revision = (previous?.revision ?? 0) + 1;
    if (previous && previous.token === clean && previous.includeTitle === includeTitle && (previous.security === true) === security
      && previous.keyHash === keyHash && JSON.stringify(previous.prefs ?? null) === JSON.stringify(prefs ?? null)
      && previous.language === language) return;
    verifyCtx(ctx);
    entries[deviceId] = { deviceId, keyHash, token: clean, includeTitle, ...(security ? { security: true } : {}), ...(prefs ? { prefs } : {}), ...(language ? { language } : {}), updatedAt: new Date().toISOString(), revision };
    syncProgress();
    await save();
    verifyCtx(ctx);
    // Recheck deferred alerts with the new prefs. Revision changes preserve deferred events.
    if (JSON.stringify(previous?.prefs ?? null) !== JSON.stringify(prefs ?? null)) void recheck(deviceId, '설정 바뀜');
  }

  async function registered(deviceId: string, ctx: RegistryAuthContext): Promise<boolean> {
    verifyCtx(ctx);
    await load();
    verifyCtx(ctx);
    const entry = entries[deviceId];
    return Boolean(entry?.token && entry.keyHash === ctx.keyHash && bindingMatches(deviceId, entry.keyHash));
  }

  /** Current device prefs for the handshake response, or undefined. */
  async function prefsOf(deviceId: string, ctx: RegistryAuthContext): Promise<PushPrefs | undefined> {
    verifyCtx(ctx);
    await load();
    verifyCtx(ctx);
    const entry = entries[deviceId];
    return entry && entry.keyHash === ctx.keyHash ? entry.prefs : undefined;
  }

  async function forget(deviceId: string): Promise<void> {
    await forgetParticipation(deviceId);
    await load();
    if (!entries[deviceId]) return;
    delete entries[deviceId];
    dropDeferred(deviceId);
    syncProgress();
    await save();
  }

  // Store sessionId sets per device beside push.json (mode 600). Ignore participation records after key changes.
  let parts: Record<string, { keyHash: string; sessions: string[] }> = {};
  let partsLoading: Promise<void> | null = null;
  let partsWriting: Promise<void> = Promise.resolve();
  const partsPath = () => join(host.dataDir(), 'remote', 'push-participation.json');
  let partsReadError: Error | null = null;
  function loadParticipation(): Promise<void> {
    partsLoading ??= readFile(partsPath(), 'utf8').then(text => JSON.parse(text) as Record<string, { keyHash?: unknown; sessions?: unknown }>, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return {};
      partsReadError = error;
      partsLoading = null;
      return undefined;
    }).catch(() => ({})).then(value => {
        if (value === undefined) return;
        partsReadError = null;
        parts = {};
        for (const [deviceId, raw] of Object.entries(value)) {
          if (typeof raw?.keyHash !== 'string' || !Array.isArray(raw.sessions)) continue;
          parts[deviceId] = { keyHash: raw.keyHash, sessions: raw.sessions.filter((id): id is string => typeof id === 'string') };
        }
      });
    return partsLoading;
  }
  function saveParticipation(): Promise<void> {
    partsWriting = partsWriting.then(async () => {
      if (partsReadError) throw partsReadError;
      await mkdir(join(host.dataDir(), 'remote'), { recursive: true, mode: 0o700 });
      const temp = `${partsPath()}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(parts), { mode: 0o600 });
      await rename(temp, partsPath());
    }).catch(error => host.log(`참여한 대화를 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
    return partsWriting;
  }
  /** Record participation on PC acceptance unless the device was revoked or its key changed. */
  async function participate(deviceId: string, keyHash: string, sessionId: string): Promise<void> {
    if (!sessionId || host.registryReset() || !bindingMatches(deviceId, keyHash)) return;
    await loadParticipation();
    if (host.registryReset() || !bindingMatches(deviceId, keyHash)) return;
    let item = parts[deviceId];
    if (!item || item.keyHash !== keyHash) item = parts[deviceId] = { keyHash, sessions: [] };
    if (item.sessions.includes(sessionId)) return;
    item.sessions.push(sessionId);
    await saveParticipation();
  }
  function participatedIn(deviceId: string, keyHash: string, sessionId: string): boolean {
    const item = parts[deviceId];
    return Boolean(item && item.keyHash === keyHash && item.sessions.includes(sessionId));
  }
  /** Clear one device on revocation or key rotation, or all devices on registry reset. */
  async function forgetParticipation(deviceId?: string): Promise<void> {
    await loadParticipation();
    if (deviceId === undefined) parts = {};
    else if (parts[deviceId]) delete parts[deviceId];
    else return;
    await saveParticipation();
  }
  /** Remove a deleted session from every device's history. */
  async function forgetSession(sessionId: string): Promise<void> {
    stopProgress(sessionId);
    await loadParticipation();
    let changed = false;
    for (const item of Object.values(parts)) {
      const at = item.sessions.indexOf(sessionId);
      if (at >= 0) { item.sessions.splice(at, 1); changed = true; }
    }
    if (changed) await saveParticipation();
  }

  async function post(url: string, body: unknown): Promise<unknown> {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Expo 응답 ${response.status}`);
    return response.json();
  }

  /**
   * Remove the token only if it still matches the one used for delivery. Preserve replacements received in later handshakes.
   * Compare and delete synchronously after loading to prevent intervening token updates.
   */
  async function dropToken(deviceId: string, token: string, keyHash: string, tokenRevision: number, opEpoch: number): Promise<void> {
    if (host.registryReset() || host.registryEpoch() !== opEpoch) return;
    await load();
    if (host.registryReset() || host.registryEpoch() !== opEpoch) return;
    const entry = entries[deviceId];
    if (!entry || entry.token !== token || entry.keyHash !== keyHash || entry.revision !== tokenRevision) return;
    if (!bindingMatches(deviceId, keyHash)) return;
    const binding = host.deviceBinding(deviceId)!;
    entries[deviceId] = { deviceId, keyHash: binding.keyHash, token: null, includeTitle: entry.includeTitle, ...(entry.security ? { security: true } : {}), ...(entry.prefs ? { prefs: entry.prefs } : {}),
      ...(entry.language ? { language: entry.language } : {}), updatedAt: new Date().toISOString(), revision: entry.revision + 1 };
    syncProgress();
    await save();
  }

  function ticketStillValid(ticket: TicketCapture, opEpoch: number): boolean {
    if (host.registryReset() || host.registryEpoch() !== opEpoch || opEpoch !== ticket.registryEpoch) return false;
    if (!bindingMatches(ticket.deviceId, ticket.keyHash)) return false;
    const entry = entries[ticket.deviceId];
    return Boolean(entry?.token && entry.token === ticket.token && entry.revision === ticket.tokenRevision && entry.keyHash === ticket.keyHash);
  }

  /** Check ticket receipts after one minute and remove tokens for unregistered devices. */
  function checkReceipts(tickets: TicketCapture[]): void {
    if (!tickets.length) return;
    const timer = setTimeout(async () => {
      try {
        if (host.registryReset()) return;
        await load();
        const valid = tickets.filter(ticket => ticketStillValid(ticket, ticket.registryEpoch));
        if (!valid.length) return;
        const answer = await post(RECEIPT_URL, { ids: valid.map(item => item.id) }) as { data?: Record<string, { status?: string; details?: { error?: string } }> };
        for (const ticket of valid) {
          if (!ticketStillValid(ticket, ticket.registryEpoch)) continue;
          const receipt = answer.data?.[ticket.id];
          if (receipt?.status === 'error' && receipt.details?.error === 'DeviceNotRegistered') {
            host.log('알림 영수증: 기기 등록이 없어 그 알림 주소를 지웠어.');
            await dropToken(ticket.deviceId, ticket.token, ticket.keyHash, ticket.tokenRevision, ticket.registryEpoch);
          }
        }
      } catch (error) { host.log(`알림 영수증 확인 실패 · ${error instanceof Error ? error.message : String(error)}`); }
    }, 60_000);
    timer.unref?.();
  }

  function bindingsMatch(captured: Map<string, string>): boolean {
    for (const [deviceId, keyHash] of captured) {
      const binding = host.deviceBinding(deviceId);
      if (!binding || binding.revoked || binding.keyHash !== keyHash) return false;
    }
    return true;
  }

  function expectedStillValid(expected: SendExpected): boolean {
    if (host.registryReset() || host.registryEpoch() !== expected.epoch) return false;
    if (expected.requireNoActive && host.activeDevices().has(expected.deviceId)) return false;
    if (!bindingMatches(expected.deviceId, expected.keyHash)) return false;
    const entry = entries[expected.deviceId];
    return Boolean(entry?.token && entry.keyHash === expected.keyHash && entry.revision === expected.tokenRevision);
  }

  function entryReady(deviceId: string, keyHash: string, token: string, tokenRevision: number, opEpoch: number): boolean {
    if (host.registryReset() || host.registryEpoch() !== opEpoch) return false;
    if (!host.enabled()) return false;
    if (!bindingMatches(deviceId, keyHash)) return false;
    const entry = entries[deviceId];
    return Boolean(entry?.token && entry.token === token && entry.revision === tokenRevision && entry.keyHash === keyHash);
  }

  /** Preview the first reply line for result or error line for failed. Return empty for terminals, other kinds or failed reads to use the kind label. */
  type TurnText = { reply?: string; error?: string; errorI18n?: unknown };
  async function readTurn(kind: string, target: PushTarget | Record<string, never>): Promise<TurnText | null> {
    const { sessionId, turnId, terminal } = target as PushTarget;
    if ((kind !== 'result' && kind !== 'failed') || !sessionId || !turnId || terminal) return null;
    return await host.turnText(sessionId, turnId).catch(() => null);
  }
  /** Build one localized line from the turn text, or return empty for unavailable text or other kinds. */
  function lineFor(kind: string, text: TurnText | null, language?: PushLanguage): string {
    if (!text) return '';
    if (kind === 'result') return replyLine(text.reply);
    if (kind !== 'failed') return '';
    return errorLine(language ? wireLocal(text.errorI18n, text.error ?? '', language) : text.error);
  }

  /** target identifies the attention item. Security notifications use {}. */
  async function send(deviceIds: string[], kind: string, target: PushTarget | Record<string, never>, title: string, expected?: SendExpected, eventId?: string,
    opts: SendOptions = {}): Promise<number> {
    if (host.registryReset()) return 0;
    const sendEpoch = host.registryEpoch();
    const bindings = new Map<string, string>();
    for (const deviceId of deviceIds) {
      const binding = host.deviceBinding(deviceId);
      if (binding && !binding.revoked) bindings.set(deviceId, binding.keyHash);
    }
    await load();
    // Fetch turn text for results and failures if any phone requested previews. Recheck registry and revision afterward.
    const turnText = deviceIds.some(id => entries[id]?.prefs?.content === 'preview') ? await readTurn(kind, target) : null;
    if (host.registryReset() || host.registryEpoch() !== sendEpoch || !host.enabled() || !bindingsMatch(bindings)) return 0;
    if (expected && !expectedStillValid(expected)) { if (opts.blocked) opts.blocked.value = true; return 0; }
    type Pending = { deviceId: string; keyHash: string; token: string; tokenRevision: number; message: Json };
    const pending: Pending[] = [];
    for (const deviceId of deviceIds) {
      const binding = host.deviceBinding(deviceId);
      if (!binding || binding.revoked || binding.keyHash !== bindings.get(deviceId)) continue;
      const entry = entries[deviceId];
      if (!entry?.token || entry.keyHash !== binding.keyHash) continue;
      // Per-device progress builders bypass kind filtering and body construction but share ticket and receipt handling.
      if (opts.build) {
        const built = opts.build(entry, entry.token);
        if (built) pending.push({ deviceId, keyHash: entry.keyHash, token: entry.token, tokenRevision: entry.revision, message: built });
        continue;
      }
      // Skip automated turn alerts for legacy registrations without prefs or if autoTurns was disabled while waiting.
      if (opts.auto && entry.prefs?.autoTurns !== true) continue;
      // Recheck kind and scope with current prefs after reading the body. Exempt test notifications.
      if (opts.filter && entry.prefs && !passesPrefs(kind, entry.prefs, participatedIn(deviceId, entry.keyHash, (target as PushTarget).sessionId))) continue;
      pending.push({ deviceId, keyHash: entry.keyHash, token: entry.token, tokenRevision: entry.revision,
        message: buildPushMessage({ token: entry.token, hostId: host.hostId(), kind, target, title, includeTitle: entry.includeTitle, prefs: entry.prefs,
          eventId, line: lineFor(kind, turnText, entry.language), outcome: opts.outcome, language: entry.language }) });
    }
    if (!pending.length) return 0;
    await load();
    if (host.registryReset() || host.registryEpoch() !== sendEpoch || !host.enabled() || !bindingsMatch(bindings)) return 0;
    if (expected && !expectedStillValid(expected)) { if (opts.blocked) opts.blocked.value = true; return 0; }
    const messages: Pending[] = [];
    for (const item of pending) {
      if (entryReady(item.deviceId, item.keyHash, item.token, item.tokenRevision, sendEpoch)) messages.push(item);
    }
    if (!messages.length) return 0;
    if (expected && !expectedStillValid(expected)) { if (opts.blocked) opts.blocked.value = true; return 0; }
    try {
      const answer = await post(SEND_URL, messages.map(item => item.message)) as { data?: Array<{ status?: string; id?: string; details?: { error?: string } }> };
      const tickets: TicketCapture[] = [];
      let sent = 0;
      for (const [index, ticket] of (answer.data ?? []).entries()) {
        if (host.registryReset() || host.registryEpoch() !== sendEpoch) return sent;
        const item = messages[index];
        if (!item) continue;
        const { deviceId, token, keyHash, tokenRevision } = item;
        if (!entryReady(deviceId, keyHash, token, tokenRevision, sendEpoch)) continue;
        if (ticket.status === 'ok' && ticket.id) {
          sent++;
          tickets.push({ id: ticket.id, deviceId, token, keyHash, tokenRevision, registryEpoch: sendEpoch });
        } else if (ticket.details?.error === 'DeviceNotRegistered') {
          host.log('알림: 기기 등록이 없어 그 알림 주소를 지웠어.');
          await dropToken(deviceId, token, keyHash, tokenRevision, sendEpoch);
        } else host.log(`알림을 보내지 못했어 · ${ticket.details?.error ?? ticket.status ?? '알 수 없음'}`);
      }
      checkReceipts(tickets);
      return sent;
    } catch (error) {
      host.log(`알림을 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  /** New attention item from the runtime. */
  async function attention(event: AttentionEvent, terminal: boolean): Promise<void> {
    if (!host.enabled() || host.registryReset()) return;
    // The phone format lacks a scheduling failure kind.
    if (event.kind === 'schedule') return;
    const target: PushTarget = { sessionId: event.sessionId };
    for (const key of ['turnId', 'queueItemId', 'approvalId', 'delegationId'] as const) if (event[key]) target[key] = event[key];
    if (terminal) target.terminal = true;
    if (event.kind === 'checks' && event.checks) target.checksNumber = event.checks.number;
    await notify(event.kind, target, event.title, { ...(event.auto === true ? { auto: true } : {}), ...(event.checks ? { outcome: event.checks.outcome } : {}) });
  }

  const tag = (deviceId: string) => deviceId.slice(0, 8);

  /** Share one PC status query across devices per notify or recheck batch. */
  function presenceRun() {
    let asked: Promise<PcState | null> | null = null;
    let value: PcState | null = null;
    return {
      get: () => (asked ??= host.pcState().catch(() => null).then(state => (value = state))),
      peek: () => value,
    };
  }

  /**
   * Decide whether to send now. Legacy phones without prefs defer only approval, question, failed and unknown while the phone app is active, regardless of PC activity.
   * Terminal events bypass PC deferral because the PC does not display them as notifications.
   */
  async function judge(deviceId: string, kind: string, target: PushTarget, presence: ReturnType<typeof presenceRun>): Promise<Verdict> {
    const entry = entries[deviceId];
    if (!entry?.token) return { action: 'drop' };
    const prefs = entry.prefs;
    if (prefs && !passesPrefs(kind, prefs, participatedIn(deviceId, entry.keyHash, target.sessionId))) return { action: 'drop' };
    if (host.activeDevices().has(deviceId)) return RESEND_KINDS.has(kind) ? { action: 'defer', reason: 'phone', ms: SKIPPED_MS } : { action: 'drop' };
    if (prefs?.skipAtPc && !target.terminal && !NO_DEFER.has(kind)) {
      const state = await presence.get();
      const front = Boolean(state && state.windowInFront && !state.locked && state.idleSeconds < prefs.awayMinutes * 60);
      host.log(`폰 알림 PC 앞 판단 · 기기 ${tag(deviceId)} · 종류 ${kind} · ${state
        ? `작업 창 ${state.windowInFront ? '앞' : '뒤'} · 잠금 ${state.locked ? '예' : '아니오'} · 마지막 입력 ${Math.round(state.idleSeconds)}초 전 · 기준 ${prefs.awayMinutes}분`
        : '상태를 모름(조회 실패·시간 초과·작업 창 없음)'} → ${front ? '미룸' : '바로 보냄'}`);
      if (front) return { action: 'defer', reason: 'pc', ms: PC_DEFER_MS, awayMinutes: prefs.awayMinutes, idleSeconds: state!.idleSeconds };
    }
    return { action: 'send' };
  }

  /** Deduplicate by eventId. Keep 50 act and 50 issue events and the latest done per session for up to 50 sessions. */
  function addDeferred(item: Deferred): void {
    let box = deferred.get(item.deviceId);
    if (!box) deferred.set(item.deviceId, box = { acts: [], done: new Map() });
    if (box.acts.some(other => other.eventId === item.eventId) || [...box.done.values()].some(other => other.eventId === item.eventId)) return;
    if (groupOf(item.kind) === 'done') {
      box.done.delete(item.target.sessionId);
      box.done.set(item.target.sessionId, item);
      while (box.done.size > DONE_MAX) box.done.delete(box.done.keys().next().value as string);
    } else {
      box.acts.push(item);
      if (box.acts.length > ACT_MAX) box.acts.splice(0, box.acts.length - ACT_MAX);
    }
    host.log(`폰 알림 미룸 · 기기 ${tag(item.deviceId)} · 종류 ${item.kind} · 이유 ${item.reason === 'pc' ? 'PC 앞' : '폰 앱이 앞'} · 기한 ${Math.round((item.deadline - item.at) / 1000)}초 · 미룬 건수 ${box.acts.length + box.done.size}`);
  }
  function removeDeferred(box: DeferredBox, item: Deferred): boolean {
    if (groupOf(item.kind) === 'done') {
      if (box.done.get(item.target.sessionId) !== item) return false;
      box.done.delete(item.target.sessionId);
      return true;
    }
    const at = box.acts.indexOf(item);
    if (at < 0) return false;
    box.acts.splice(at, 1);
    return true;
  }
  function dropDeferred(deviceId: string): void {
    deferred.delete(deviceId);
    const timer = idleTimers.get(deviceId);
    if (timer) { clearTimeout(timer); idleTimers.delete(deviceId); }
    const retry = retryTimers.get(deviceId);
    if (retry) { clearTimeout(retry); retryTimers.delete(deviceId); }
  }
  /** Clear deferred lists and timers on device revocation, remote disablement, shutdown or registry reset. */
  function clearDeferred(): void {
    clearProgress();
    deferred.clear();
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
  }
  /** Recheck failed lookups after 30 seconds, dropping expired entries then. */
  function armRetry(deviceId: string): void {
    if (retryTimers.has(deviceId)) return;
    const timer = setTimeout(() => { retryTimers.delete(deviceId); void recheck(deviceId, '조회 재시도'); }, RETRY_MS);
    timer.unref?.();
    retryTimers.set(deviceId, timer);
  }

  /** Recheck at last input plus awayMinutes. If the PC remains active, reschedule using the latest input. */
  function armIdle(deviceId: string, awayMinutes: number, idleSeconds: number): void {
    const old = idleTimers.get(deviceId);
    if (old) clearTimeout(old);
    const wait = Math.max(1, awayMinutes * 60 - idleSeconds + 1) * 1000;
    const timer = setTimeout(() => { idleTimers.delete(deviceId); void recheck(deviceId, '입력 타이머'); }, wait);
    timer.unref?.();
    idleTimers.set(deviceId, timer);
  }

  /** Assign one ID per notification event and reuse it after deferral. */
  async function notify(kind: string, target: PushTarget, title: string, extra: { auto?: true; outcome?: CheckOutcome } = {}): Promise<void> {
    if (!host.enabled() || host.registryReset()) return;
    const opEpoch = host.registryEpoch();
    const bindings = new Map<string, string>();
    for (const deviceId of host.phones()) {
      const binding = host.deviceBinding(deviceId);
      if (binding && !binding.revoked) bindings.set(deviceId, binding.keyHash);
    }
    await load();
    if (!host.enabled() || host.registryReset() || host.registryEpoch() !== opEpoch || !bindingsMatch(bindings)) return;
    const targets: string[] = [];
    const eventId = randomUUID();
    await loadParticipation();
    const presence = presenceRun();
    const verdicts = new Map<string, Verdict>();
    for (const [deviceId, keyHash] of bindings) {
      const binding = host.deviceBinding(deviceId);
      if (!binding || binding.revoked || binding.keyHash !== keyHash) continue;
      // Only devices with autoTurns enabled receive automated turn completions. Exclude legacy devices without prefs.
      // Filter here to keep automatic turn metadata out of judge, deferral and retry paths.
      if (extra.auto && entries[deviceId]?.prefs?.autoTurns !== true) continue;
      verdicts.set(deviceId, await judge(deviceId, kind, target, presence));
    }
    // Skip both delivery and deferral if the registry changed during lookup.
    if (!host.enabled() || host.registryReset() || host.registryEpoch() !== opEpoch || !bindingsMatch(bindings)) return;
    for (const [deviceId, verdict] of verdicts) {
      if (verdict.action === 'send') { targets.push(deviceId); continue; }
      if (verdict.action === 'drop') continue;
      // Capture stateAt for deferred terminal approvals to identify the same pending request later. Skip resolved approvals.
      let stateAt: string | undefined;
      if (target.terminal && kind === 'approval') {
        const state = await host.pending(target, kind).catch(() => null);
        if (state && !state.pending) continue;
        stateAt = state?.stateAt;
      }
      const now = Date.now();
      addDeferred({ at: now, deadline: now + verdict.ms, reason: verdict.reason, kind, target, ...(stateAt ? { stateAt } : {}), title, eventId, deviceId,
        keyHash: bindings.get(deviceId)!, registryEpoch: opEpoch, ...(extra.auto ? { auto: true as const } : {}) });
      if (verdict.reason === 'pc') armIdle(deviceId, verdict.awayMinutes!, verdict.idleSeconds!);
    }
    if (targets.length) {
      const sent = await send(targets, kind, target, title, undefined, eventId, { filter: true, ...(extra.outcome ? { outcome: extra.outcome } : {}), ...(extra.auto ? { auto: true as const } : {}) });
      host.log(`폰 알림 발송 · 종류 ${kind} · 경로 바로 · 대상 ${targets.length}대 · 성공 ${sent}`);
    }
  }

  /** Serialize rechecks per device and skip empty lists. */
  function recheck(deviceId: string, why: string): Promise<void> {
    const box = deferred.get(deviceId);
    if (!box || (!box.acts.length && !box.done.size)) return Promise.resolve();
    const next = (chains.get(deviceId) ?? Promise.resolve()).then(() => revisit(deviceId, why))
      .catch(error => host.log(`폰 알림 다시 보기 실패 · 기기 ${tag(deviceId)} · ${error instanceof Error ? error.message : String(error)}`));
    chains.set(deviceId, next);
    void next.then(() => { if (chains.get(deviceId) === next) chains.delete(deviceId); });
    return next;
  }

  /** Check expiry, device binding, pending status and delivery rules in order. Resend with the same eventId and current token and prefs. */
  async function revisit(deviceId: string, why: string): Promise<void> {
    const box = deferred.get(deviceId);
    if (!box) return;
    if (!host.enabled() || host.registryReset()) { dropDeferred(deviceId); return; }
    const list = [...box.acts, ...box.done.values()].sort((a, b) => a.at - b.at);
    if (!list.length) { deferred.delete(deviceId); return; }
    await load();
    await loadParticipation();
    const count = { sent: 0, kept: 0, expired: 0, binding: 0, handled: 0, filtered: 0, unknown: 0, reconnected: 0 };
    const presence = presenceRun();
    let restored = false;
    for (const item of list) {
      const current = deferred.get(deviceId);
      if (!current || !removeDeferredCheck(current, item)) continue;
      if (Date.now() >= item.deadline) { removeDeferred(current, item); count.expired++; continue; }
      // On reconnect, stop disconnect processing and drop alerts deferred while the phone app was active.
      if (why === '연결 닫힘' && item.reason === 'phone' && host.activeDevices().has(deviceId)) { removeDeferred(current, item); count.reconnected++; continue; }
      const binding = host.deviceBinding(deviceId);
      if (host.registryReset() || item.registryEpoch !== host.registryEpoch() || !binding || binding.revoked || binding.keyHash !== item.keyHash) {
        removeDeferred(current, item); count.binding++; continue;
      }
      const state = await host.pending(item.stateAt ? { ...item.target, stateAt: item.stateAt } : item.target, item.kind).catch(() => null);
      if (!state) { count.unknown++; count.kept++; continue; }
      if (!state.pending) { removeDeferred(current, item); count.handled++; continue; }
      // Retry deferred automated turn alerts only with autoTurns enabled.
      if (item.auto && entries[deviceId]?.prefs?.autoTurns !== true) { removeDeferred(current, item); count.filtered++; continue; }
      const verdict = await judge(deviceId, item.kind, item.target, presence);
      if (!deferred.get(deviceId) || !removeDeferredCheck(deferred.get(deviceId)!, item)) continue;
      if (verdict.action === 'drop') { removeDeferred(current, item); count.filtered++; continue; }
      if (verdict.action === 'defer') {
        // Refresh the reason and expiry on repeated deferral (120 seconds for phone activity, 2 hours for PC activity).
        item.reason = verdict.reason;
        item.deadline = Date.now() + verdict.ms;
        count.kept++;
        continue;
      }
      removeDeferred(current, item);
      const entry = entries[deviceId];
      if (!entry) { count.filtered++; continue; }
      const expected: SendExpected = { epoch: host.registryEpoch(), deviceId, keyHash: item.keyHash, tokenRevision: tokenRevisionOf(deviceId), requireNoActive: true };
      if (!expectedStillValid(expected)) { count.binding++; continue; }
      const blocked = { value: false };
      count.sent += await send([deviceId], item.kind, item.target, item.title, expected, item.eventId, { filter: true, blocked, ...(item.auto ? { auto: true as const } : {}) });
      // Requeue for preference rechecks if the revision changed during content loading, unless the device binding changed.
      // Preserve any newer completion deferred for the same session while waiting.
      const newerDone = groupOf(item.kind) === 'done' && deferred.get(deviceId)?.done.has(item.target.sessionId);
      if (blocked.value && !newerDone && !host.registryReset() && item.registryEpoch === host.registryEpoch() && bindingMatches(deviceId, item.keyHash)) {
        const now = Date.now();
        addDeferred({ ...item, at: now, deadline: now + (item.reason === 'pc' ? PC_DEFER_MS : SKIPPED_MS) });
        restored = true;
      }
      host.log(`폰 알림 발송 · 종류 ${item.kind} · 경로 다시 보기(${why}) · 대상 1대 · 성공 ${count.sent}`);
    }
    host.log(`폰 알림 다시 보기 · 기기 ${tag(deviceId)} · 계기 ${why} · 대상 ${list.length}건 → 보냄 ${count.sent} · 유지 ${count.kept}(처리 확인 못 함 ${count.unknown}) · `
      + `버림: 기한 ${count.expired}, 기기 결속 ${count.binding}, 처리됨 ${count.handled}, 거름 ${count.filtered}, 다시 연결 ${count.reconnected}`);
    // Reschedule remaining PC deferrals using the latest input plus awayMinutes.
    const left = deferred.get(deviceId);
    const observed = presence.peek();
    const prefs = entries[deviceId]?.prefs;
    if (left && prefs?.skipAtPc && [...left.acts, ...left.done.values()].some(item => item.reason === 'pc')) {
      // Assume recent input on PC status lookup failure to keep the away timer active.
      if (observed || !idleTimers.has(deviceId)) armIdle(deviceId, prefs.awayMinutes, observed?.idleSeconds ?? 0);
    } else if (!left || ![...left.acts, ...left.done.values()].some(item => item.reason === 'pc')) {
      const timer = idleTimers.get(deviceId);
      if (timer) { clearTimeout(timer); idleTimers.delete(deviceId); }
    }
    if (left && count.unknown) armRetry(deviceId);
    if (restored && why !== '발송 막힘 뒤') void recheck(deviceId, '발송 막힘 뒤');
  }
  /** Check whether another path removed this entry while waiting. */
  function removeDeferredCheck(box: DeferredBox, item: Deferred): boolean {
    return groupOf(item.kind) === 'done' ? box.done.get(item.target.sessionId) === item : box.acts.includes(item);
  }

  /** Recheck this device's deferred notifications when its event connection closes. */
  async function connectionClosed(deviceId: string): Promise<void> {
    if (host.registryReset()) return;
    const binding = host.deviceBinding(deviceId);
    if (!binding || binding.revoked) { dropDeferred(deviceId); return; }
    await recheck(deviceId, '연결 닫힘');
  }

  /** On screen lock or window backgrounding reported by the main process, recheck every device with PC deferrals. */
  function pcAway(): void {
    for (const [deviceId, box] of deferred) {
      if ([...box.acts, ...box.done.values()].some(item => item.reason === 'pc')) void recheck(deviceId, 'PC 앞 벗어남');
    }
  }

  // On lair:changed from runtime feedPhone, push progress only to devices with prefs.progress enabled.
  // With no subscribers, check only the in-memory set. Read one turn via remote-open at most every 15 seconds per session. Poll active turns every 15 seconds even without signals.

  /** Rebuild the enabled set from entries. Remove departed devices from tracking and clear all tracking if none remain. */
  function syncProgress(): void {
    const next = new Set<string>();
    for (const entry of Object.values(entries)) if (entry.token && entry.prefs?.progress === true) next.add(entry.deviceId);
    progressDevices = next;
    for (const [sessionId, track] of progressTracks) {
      for (const id of track.sent.keys()) if (!next.has(id)) track.sent.delete(id);
      if (!next.size) stopProgress(sessionId);
    }
  }
  /** Clear session tracking and timer on completion, session deletion or loss of all subscribers. */
  function stopProgress(sessionId: string): void {
    const track = progressTracks.get(sessionId);
    if (!track) return;
    if (track.timer) clearTimeout(track.timer);
    progressTracks.delete(sessionId);
    progressLast.delete(sessionId);
  }
  /** Clear tracking on PC shutdown, remote disablement, registry reset or global opt-out. In-flight probes must leave cleared state intact. */
  function clearProgress(): void {
    for (const track of progressTracks.values()) if (track.timer) clearTimeout(track.timer);
    progressTracks.clear();
    progressLast.clear();
  }
  /** Exclude phones actively watching via the event stream using judge's activity check. */
  function progressTargets(): string[] {
    if (!progressDevices?.size) return [];
    const active = host.activeDevices();
    return [...progressDevices].filter(id => !active.has(id));
  }
  function armProgress(sessionId: string, track: ProgressTrack, delay: number): void {
    const timer = setTimeout(() => { track.timer = null; void runProgress(sessionId, track); }, delay);
    timer.unref?.();
    track.timer = timer;
  }

  /**
   * Ignore session changes without subscribers. Keep one timer per tracked session.
   * Schedule at max(last read + 15 seconds, now). Leave pending timers and reads alone. Active probes reschedule on completion.
   */
  function progress(sessionId: string): void {
    if (!host.enabled() || host.registryReset()) return;
    if (progressDevices === null) { void load().then(() => { if (progressDevices !== null) progress(sessionId); }); return; }
    const existing = progressTracks.get(sessionId);
    if (!progressDevices.size || (!existing && !progressTargets().length)) return;
    const track = existing ?? { timer: null, busy: false, running: false, failures: 0, sent: new Map<string, number>() };
    if (!existing) progressTracks.set(sessionId, track);
    if (track.busy || track.timer) return;
    const now = Date.now();
    armProgress(sessionId, track, Math.max((progressLast.get(sessionId) ?? 0) + PROGRESS_MIN_MS, now) - now);
  }

  /**
   * Read the last turn once via remote-open. While running, always schedule another probe 15 seconds after sending, even without changes.
   * On done, failed or stopped, send completion once to prior progress recipients and clear tracking. Clear missing sessions silently.
   */
  async function runProgress(sessionId: string, track: ProgressTrack): Promise<void> {
    track.busy = true;
    const epoch = host.registryEpoch();
    const live = () => progressTracks.get(sessionId) === track && !host.registryReset() && host.registryEpoch() === epoch && host.enabled();
    try {
      const targets = progressTargets();
      if (!targets.length) { stopProgress(sessionId); return; }
      progressLast.set(sessionId, Date.now());
      const session = (await host.progressOpen(sessionId)).state.session;
      if (!live()) return;
      const info = session?.turns.length ? progressOf(session.turns[session.turns.length - 1]!) : null;
      track.failures = 0;
      if (!info) { stopEnded(sessionId); return; }
      if (info.state === 'running') {
        track.running = true;
        await sendProgress(sessionId, track, info, targets, true);
        if (live()) armProgress(sessionId, track, PROGRESS_MIN_MS);
        return;
      }
      // Send completion only if the turn ran and at least one device received progress.
      if (track.running) await sendProgress(sessionId, track, info, targets.filter(id => track.sent.has(id)), false);
      if (live()) stopEnded(sessionId);
    } catch (error) {
      host.log(/* i18n-keep: PC log */ `폰 진행 푸시 실패 · ${error instanceof Error ? error.message : String(error)}`);
      // Retry active tracking after 15 seconds on read failure. Stop after three consecutive failures until the next change signal.
      if (live()) {
        track.failures += 1;
        if (track.failures >= 3 || !track.running) stopEnded(sessionId);
        else armProgress(sessionId, track, PROGRESS_MIN_MS);
      }
    } finally {
      track.busy = false;
    }
  }

  /** Clear tracking but retain the read time for 15 seconds to prevent immediate rereads from repeated completion signals. */
  function stopEnded(sessionId: string): void {
    const readAt = progressLast.get(sessionId) ?? Date.now();
    stopProgress(sessionId);
    progressLast.set(sessionId, readAt);
    if (progressLast.size > 100) {
      const cutoff = Date.now() - PROGRESS_MIN_MS;
      for (const [id, at] of progressLast) if (at < cutoff && !progressTracks.has(id)) progressLast.delete(id);
    }
  }

  /** Send cached turn data. Record delivery times per device while running and send completion only to those recipients. */
  async function sendProgress(sessionId: string, track: ProgressTrack, info: NonNullable<ReturnType<typeof progressOf>>, ids: string[], running: boolean): Promise<void> {
    if (!ids.length) return;
    const to = ids;
    const now = Date.now();
    if (running) { for (const id of to) track.sent.set(id, now); progressLast.set(sessionId, now); }
    const hostId = host.hostId();
    const sent = to.length ? await send(to, 'progress', { sessionId }, '', undefined, undefined, { build: (entry, token) => entry.prefs?.progress === true
      ? buildProgressMessage({ token, hostId, sessionId, turnId: info.turnId, state: info.state, startedAt: info.startedAt, updatedAt: info.updatedAt,
        ...(info.steps !== undefined ? { steps: info.steps } : {}),
        // Share the current activity title only when content is beyond kind and titles are enabled.
        // Recorded titles can be raw tool IDs, so render the display key in the device language.
        ...(info.step && entry.prefs.content !== 'kind' && entry.includeTitle ? { step: clip(wireLocal(info.stepI18n, info.step, entry.language ?? 'ko')) } : {}) })
      : null }) : 0;
    host.log(/* i18n-keep: PC log */ `폰 진행 푸시 · 상태 ${info.state} · 대상 ${to.length}대 · 성공 ${sent}`);
  }

  async function test(deviceId: string, ctx: RegistryAuthContext): Promise<boolean> {
    verifyCtx(ctx);
    await load();
    verifyCtx(ctx);
    const entry = entries[deviceId];
    if (!entry?.token || entry.keyHash !== ctx.keyHash) return false;
    const title = entry.language ? wireLocal(wire('wireRemote.push.testTitle'), '시험 알림', entry.language) : '시험 알림';
    return await send([deviceId], 'result', { sessionId: '00000000-0000-0000-0000-000000000000' }, title, undefined, randomUUID()) > 0;
  }

  return { set, registered, prefsOf, forget, participate, forgetParticipation, forgetSession, attention, notify, progress, clearProgress, connectionClosed, pcAway, clearDeferred, test };
}
