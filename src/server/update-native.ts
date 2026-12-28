import { randomUUID } from 'node:crypto';
import { checkpoints } from '../backend/checkpoint-native.js';
import { ioError, type PackageIo } from './package-native.js';

export type Phase = 'prepared' | 'draining' | 'backed-up' | 'switched' | 'restarting' | 'healthy' | 'rolled-back' | 'stuck' | 'aborted';
export type Result = 'healthy' | 'switched' | 'rolled-back' | 'stuck' | 'aborted';

export interface Side { folder: string; build: string; release: number; storeVersion: number }
export interface BackupRecord { path: string; integrity: string; matchesSource: boolean }

/** Write update-journal.json atomically in the installation directory at each step. A false settled flag marks an unfinished update. */
export interface Journal {
  id: string;
  startedAt: string;
  updatedAt: string;
  dataDir: string;
  from: Side;
  to: Side;
  phase: Phase;
  settled: boolean;
  backup?: BackupRecord;
  wasRunning: boolean;
  service: 'systemd' | null;
  remoteStateBefore: string | null;
  bootNonceBefore: string | null;
  maintenanceId?: string;
  message?: string;
}

export interface HistoryEntry { id?: string; at: string; from: { release: number; build: string }; to: { release: number; build: string }; result: Result; reason?: string; backup?: string }
export interface FailedRelease { release: number; build: string; at: string; reason: string }
export interface History { format: 1; entries: HistoryEntry[]; failed: FailedRelease[] }

interface Issue { message: string; io: PackageIo; invalid: boolean; source: string; fatal: boolean }
interface State { journal: string; history: string; supplemented: boolean; issue: Issue }
interface Stage extends Side { root: string; dir: string; platform: string }
interface Expected {
  archive: string; install: string; uuid: string; machine: string; asset: boolean; build: string;
  feed: boolean; release: number; version: string; storeVersion: number;
}
interface Finish {
  install: string; pid: number; journal: string; stamp: string; phase: Result; message: string;
  failure: string; before: string; restore: boolean; previous: string; target: string;
}
interface Versions { removed: string[]; kept: string[]; skipped: string; io: PackageIo }
type ReadMode = 'journal' | 'history' | 'status' | 'apply' | 'recover';
interface UpdateNative {
  suExtract(cancel: { cancel(): void }, ask: Expected): Promise<{ stage: Stage; issue: Issue }>;
  suPlace(install: string, stage: Stage): Promise<Issue>;
  suRead(install: string, mode: ReadMode, pid: number, stamp: string): State;
  suCommit(install: string, pid: number, folder: string, journal: string, changes: string): State;
  suFinish(ask: Finish): Promise<{ state: State; pruned: boolean; versions: Versions }>;
  suClearStaging(install: string): Promise<Issue>;
}

function native(): UpdateNative { return checkpoints() as unknown as UpdateNative; }

function checkIssue({ message, io, invalid, source, fatal }: Issue): void {
  if (io.call) {
    const error = ioError(io);
    if (!message) throw error;
    message += io.call === 'read' && !io.path ? error.message.slice(0, -3) : error.message;
  }
  if (invalid) {
    // V8 diagnostics vary by runtime version and include source excerpts.
    try { JSON.parse(source); } catch (error) { throw new Error(message + (error as Error).message); }
    throw new Error(message + 'JSON input exceeds parser limits');
  }
  if (fatal) throw new TypeError(message);
  if (message) throw new Error(message);
}

export function readUpdate(install: string, mode: ReadMode) {
  const state = native().suRead(install, mode, process.pid, new Date().toISOString());
  checkIssue(state.issue);
  return {
    journal: state.journal ? JSON.parse(state.journal) as Journal | null : null,
    history: JSON.parse(state.history) as History,
    supplemented: state.supplemented,
  };
}

export function readJournal(install: string): Journal | null { return readUpdate(install, 'journal').journal; }

export function extractionCancel(): { cancel(): void } { return new (checkpoints().PruvCancel)(); }

export async function extractAndVerify(cancel: { cancel(): void }, archive: string, install: string, asset?: { build: string }, feed?: { release: number; version: string; storeVersion: number }) {
  const { stage, issue } = await native().suExtract(cancel, {
    archive, install, uuid: randomUUID(), machine: process.platform + '-' + process.arch,
    asset: !!asset, build: asset?.build ?? '', feed: !!feed, release: feed?.release ?? 0,
    version: feed?.version ?? '', storeVersion: feed?.storeVersion ?? 0,
  });
  checkIssue(issue);
  return stage;
}

export async function placeStage(install: string, stage: Stage) { checkIssue(await native().suPlace(install, stage)); }
export async function clearStaging(install: string) { checkIssue(await native().suClearStaging(install)); }

interface JournalOwner { env: { installDir: string }; journal: Journal }

function accept(owner: JournalOwner, state: State) {
  if (state.journal) owner.journal = JSON.parse(state.journal) as Journal;
  checkIssue(state.issue);
}

export function saveJournal(owner: JournalOwner, patch: Partial<Journal>, folder = '') {
  const changes = JSON.stringify({ ...patch, updatedAt: new Date().toISOString() });
  accept(owner, native().suCommit(owner.env.installDir, process.pid, folder, JSON.stringify(owner.journal), changes));
}

export function pointCurrent(install: string, folder: string) {
  checkIssue(native().suCommit(install, process.pid, folder, '', '').issue);
}

export async function finishUpdate(owner: JournalOwner, phase: Result, message: string,
  options: { failure?: string; before?: Partial<Journal>; restore?: boolean } = {}) {
  const { journal } = owner;
  const stamp = new Date().toISOString();
  const { state, pruned, versions } = await native().suFinish({
    install: owner.env.installDir, pid: process.pid, journal: JSON.stringify(journal), stamp, phase, message,
    failure: options.failure ?? '', before: options.before ? JSON.stringify({ ...options.before, updatedAt: stamp }) : '',
    restore: options.restore ?? false, previous: journal.from.folder, target: journal.to.folder,
  });
  accept(owner, state);
  if (!pruned) return {};
  const { removed, kept, io } = versions;
  const skipped = io.call ? ioError(io).message : versions.skipped;
  return { versions: { removed, kept, ...(skipped ? { skipped } : {}) } };
}
