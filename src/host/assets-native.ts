import { join } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import type { PathReader } from '../logic/icon-pack';
import type { ThemeZipReader } from '../logic/theme-package';

/** Return only the ZIP validation result and offending entry name. Omit the full entry list. */
export interface ArchiveIndex {
  compared: boolean;
  checked?: boolean;
  linkError?: number;
  errorCode: number;
  errorName: string;
  errorIndex: number;
}

export interface StopFlag {
  cancel(): void;
}

export interface Verifier {
  PruvCancel: new () => StopFlag;
  videoKind(signal: StopFlag, path: string, window: number, boxes: number, maximum: number): Promise<number>;
  buildCheck(signal: StopFlag, path: string, wanted: string, expected: number): Promise<number>;
  /** error identifies the pruv_fs failure and os gives the underlying OS error number, or zero if absent. */
  digestFile(signal: StopFlag, path: string, compact: boolean): Promise<{ code: number; error: number; os: number; digest: string }>;
  verifyFiles(signal: StopFlag, root: string, path: string, field: string, build: string, extra: string): Promise<{ code: number; name: string; digest: string; inventory: string[]; error: number; os: number } | null>;
  /** Node error code name. Leave blank for POSIX errno so the host can supply the name. */
  osErrorName(windows: boolean, os: number, error: number): string;
  verifyListedFiles?: Verifier['verifyFiles'];
  verifySignature(signal: StopFlag, key: Buffer, message: string, signature: Buffer): Promise<boolean>;
}

interface ChunkHasher {
  update(data: Uint8Array): void;
  finish(): string;
}

export interface FeedFacts {
  format: boolean;
  channel: boolean;
  release: number;
  fields: boolean;
  store: number;
  desktop: boolean;
  server: boolean;
  split: number;
  assets: {
    shape: boolean;
    allowed: boolean;
    sha: string;
    size: number;
    build: boolean;
    bundle: boolean;
    executable: boolean;
  }[];
  notes: { kind: string; ko: number; en: number }[];
}

interface FontDetails {
  weight: number;
  italic: boolean;
  offset: number;
  size: number;
  roman: boolean;
}

export interface TarStep { name: string; action: number; size: number; executable: boolean; create: string[]; offset: number }

/** Response headers arrive as flat name and value pairs. */
interface PreviewHead { status: number; first: number; last: number; body: boolean; headers: string[] }
interface PreviewBox { ok: boolean; width: number; height: number }

/** Decisions and file work for the files and pictures the screen shows. */
interface Preview {
  previewRange(header: string, size: number): [number, number, number];
  previewContainer(head: Uint8Array, media: string): string;
  previewUnchanged(regular: boolean, size: number, wanted: number, mtime: string, modified: string): boolean;
  previewMediaSource(media: string, path: string, size: number, modified: string, windows: boolean): string;
  previewAudioReadable(media: string, size: number): boolean;
  previewMediaHead(range: string, size: number, mime: string): PreviewHead;
  previewCanvasParts(pathname: string, windows: boolean): { ok: boolean; parts: string[]; mime: string };
  previewCanvasHeaders(internet: boolean, scheme: string, sandbox: string): string[];
  previewSameFile(regular: boolean, present: boolean, opened: string, current: string): boolean;
  previewCanvasSpan(range: string, size: number, scanLimit: number): { status: number; first: number; last: number; scan: number };
  previewCanvasHead(mime: string, size: number, status: number, first: number, last: number, style: number): string[];
  previewGuestHead(status: number, mime: string, methodHead: boolean, hasRange: boolean, range: string,
    hasLength: boolean, length: string, styleType: boolean): { status: number; relay: boolean; styled: boolean; headers: string[] };
  previewStyledLength(total: number, style: number): string;
  previewCanvasSource(path: string, windows: boolean): boolean;
  previewGuestCanvas(id: string, entry: string, windows: boolean): boolean;
  previewBoardPath(host: string, pathname: string, versionMax: number, variants: string[]): { ok: boolean; id: string; version: number; variant: string };
  previewBoardHead(stream: boolean, size: number, mtimeMs: number, mime: string, range: string, hasIfRange: boolean, ifRange: string): PreviewHead;
  previewThumb(value: string, maximum: number): { ok: boolean; data: Buffer };
  previewEncodedSize(data: Uint8Array): { ok: boolean; width: number; height: number; shortSide: number; square: boolean };
  previewSourceImage(data: Uint8Array, reply: boolean): { ok: boolean; mime: string; original: boolean };
  previewThumbnailSource(media: string, path: string, size: number, modified: string, windows: boolean, noBytes: boolean,
    reply: boolean, svgCandidate: boolean): { kind: number; key: string };
  previewThumbnailRoute(media: string, platform: string, forced: string, svgCandidate: boolean, hasBytes: boolean,
    hasOs: boolean): { kind: number; encodeFirst: boolean; rejectTransparent: boolean };
  previewThumbnailFallback(media: string, platform: string, hasOs: boolean, data: Uint8Array): boolean;
  previewSameSource(path: string, size: number, modified: string, nextPath: string, nextSize: number, nextModified: string): boolean;
  previewCover(remote: boolean, length: number): number;
  previewCacheable(length: number): boolean;
  previewSvgBox(width: number, height: number, reply: boolean): PreviewBox;
  previewViewBox(width: number, height: number, side: number, pixels: number, root: number): PreviewBox;
  previewViewFits(bytes: number): boolean;
  previewFit(width: number, height: number, mode: number): { code: number; width: number; height: number };
  previewRetryBox(width: number, height: number, initial: number): number;
  previewTransparent(pixels: Uint8Array): boolean;
  previewPainted(bitmap: Uint8Array): boolean;
  previewPagePainted(pixels: Uint8Array, width: number, height: number): boolean;
  previewBackdrop(pixels: Uint8Array, width: number, height: number, scale: number): { ok: boolean; x: number; y: number; width: number; height: number };
  /** Empty when the audio carries no usable cover. */
  audioArt(signal: StopFlag, path: string, size: number, modified: string): Promise<string>;
  mediaRead(signal: StopFlag, path: string, size: number, modified: string): Promise<{ ok: boolean; data: Buffer }>;
  previewImagePath(path: string, windows: boolean): boolean;
  previewImageSize(regular: boolean, size: number, maximum: number): boolean;
  previewImagePng(data: Uint8Array, maximum: number): { ok: boolean; width: number; height: number };
}

interface Assets extends ThemeZipReader, Verifier, Preview {
  streamRange(header: string, size: number): [number, number, number];
  archiveName(name: string): number;
  themeTarget(id: string, global: boolean, name: string, extensions: readonly string[]): boolean;
  assetStart(total: number, encoded: number, padding: number, chunk: number, video: boolean, ordinary: number, large: number): number;
  stagePlan(kind: string, bytes: Uint8Array, held: number[], now: number, count: number, capacity: number): number[];
  packageAction(op: number, web: boolean, id: string, present: boolean, name: number): number;
  targetRows: import('../logic/theme-values').TargetRows;
  sceneRequest(id: string, path: string, maximum: number, depth: number, known: boolean): boolean;
  sceneProblem: import('../logic/theme-scene').ScenePlan;
  importNames(installed: string[], keys: string[], width: number): number[];
  transferIds(ids: string[], limit: number, single: boolean): boolean;
  packageRows: import('../logic/theme-package').PackageRows;
  transferChoices(keys: string[], edits: string[], picks: string[], allowed: string[], ends: number[]): number[];
  remoteRows(local: string[], remote: string[]): number[];
  storeNotice(known: boolean, equal: boolean, user: boolean, mismatch: boolean): number;
  storePlanned(license: boolean, source: boolean, notice: boolean): number;
  updateName(empty: boolean, dot: boolean, parent: boolean, invalid: boolean): number;
  updateCancel(manual: boolean, automatic: boolean, running: boolean, waiting: boolean): number;
  measurePaths(paths: string[], first: number): number[];
  measureMissing(sizes: number[]): number[];
  usageSum(paths: string[], sizes: number[], reads: number[], previous: number, bytes: number): { fonts: number; total: number; retry: number[]; memo: number[] };
  usageLimit(fonts: number, total: number, others: number, fontMax: number, themeMax: number, allMax: number): number;
  usagePlan(fonts: number[], sizes: number[], documents: number[], pending: number[], extra: number, others: number, fontMax: number, themeMax: number, allMax: number, confirm: boolean, initial: boolean): { code: number; keep: number; total: number; retry: number[]; confirm: boolean };
  noticeCompare(license: string, source: string, requested: string, origin: string, left: boolean, right: boolean): number;
  noticeBytes(left: Uint8Array, right: Uint8Array): boolean;
  fontNote(known: boolean, user: boolean, source: boolean, valid: boolean, pinned: boolean, legacy: boolean): number;
  noticeValid(policy: number, text: boolean, hash: string, pin: string): boolean;
  downloadStart(existing: number, position: number, target: number): { offset: number; remove: boolean; receive: boolean; cached: boolean };
  writeQueue(platform: string, offset: number): { append: boolean; capacity: number; batch: number; delay: number };
  sandboxResult(cancel: boolean, installed: boolean, staged: boolean, current: string, fresh: string): number;
  linkMatch(size: number, target: number, hashed: boolean, digest: string, expected: string): number;
  linkConflict(code: string, copying: boolean): number;
  linkCandidate(previous: number): { index: number; suffix: string };
  linkExtension(name: string, width: number): number;
  linkLock(disposed: boolean, cancelledWait: boolean, held: boolean): number;
  downloadOutcome(failed: boolean, stopped: boolean, newer: boolean, count: number, link: boolean): number;
  winIndex(pids: number[], pid: number): number;
  winInside(path: string, prefix: string): boolean;
  winTargets(flags: number[], names: string[], paths: number[], executable: string): number[];
  winCandidate(target: number, resolved: boolean, path: string, prefix: string): number;
  bridgeScript(script: string, expected: string): boolean;
  pathRecheck(paths: string[], ids: number[], split: number, file: string, regular: boolean): Promise<number>;
  sameDirectories(paths: string[], ids: number[], file: string, regular: boolean): Promise<number>;
  historyNumbers(names: string[]): number[];
  historyFit(charges: number[], limit: number): number;
  TarReader: new (entries: number, bytes: number, longLimit: number) => {
    batch(data: Buffer, eof: boolean): Promise<TarStep[]>;
    cancel(): void;
  };
  Transfer: new (total: number, offset: number, codes: number[]) => {
    position(): number;
    space(free: number, copies: number): boolean;
    response(status: number, start: number, total: number): number;
    length(bytes: number): boolean;
    complete(size: number): boolean;
    done(size: number, digest: string, expected: string): boolean;
  };
  pairEvent(phase: string, event: string, success: boolean): number;
  processStart(ticks: number, boot: number): number;
  sameStart(actual: number, saved: number, exact: boolean): boolean;
  claimResult(probe: string, status: string, actual: number, saved: number): number;
  helperProbe(claim: string, stage: string): number;
  lockProbe(alive: boolean, own: boolean, held: boolean, clock: boolean, probe: boolean): number;
  lockClock(kind: string, actual: number, saved: number, exact: boolean): boolean;
  releaseStale(claim: string, unchanged: boolean): boolean;
  staleJob(stage: string, same: boolean, active: readonly string[], helper: string, installed: boolean, previous: boolean): number;
  installPlace(path: string, mac: boolean): number;
  validMark(same: boolean, numeric: boolean): boolean;
  helperKind(platform: string): number;
  launchPid(text: string, pid: number): boolean;
  handoffRecord(present: boolean, same: boolean): number;
  stopHelper(kind: number, managed: boolean, recorded: boolean): boolean;
  copyAction(regular: boolean, versioned: boolean): number;
  imagePlan(b: Uint8Array, limit: number, side: number, pixels: number): number;
  imageOutput(large: boolean, size: number, limit: number): number;
  fontPlan(data: Uint8Array, unpack: number, table: number, limit: number, budget: number): {
    kind: number; info?: FontDetails; data: number; packed: number; need: number;
    name: number; nameSize: number; style: number; styleSize: number;
  };
  fontDetails(names: Uint8Array, style: Uint8Array, limit: number, budget: number): FontDetails;
  leadingArgs(line: string): string[];
  winRows(rows: { pid: number; parent: number; start: number; session: number | null }[], own: number, personal: boolean): number[] | null;
  winOwner(own: number, recorded: number, actual: string, expected: string): boolean;
  winIcon(names: string[]): number;
  winPublisher(id: string): boolean;
  replaceInstaller(folder: string, same: boolean): boolean;
  otherMac(args: string[], executables: string[], directory: string, script: string): boolean;
  otherProcesses(rows: { pid: number; ppid: number; comm: string }[], own: number, prefix: string): number[] | null;
  procCandidates(paths: string[], prefix: string): number[];
  otherLinux(first: boolean, live: boolean, ancestor: number, own: number): boolean;
  pairBusy(phase: string): boolean;
  pairStart(ready: boolean, target: string, phase: string, permission: boolean, installed: string): boolean;
  pairConnection(phase: string, permission: boolean, target: string, installed: string, hello: boolean): number;
  pairFailed(job: string, previous: string, outcome: string): boolean;
  pairPending(phase: string, host: string, requested: string): boolean;
  transferFailure(stalled: boolean, aborted: boolean, disconnected: boolean): number;
  downloadRange(header: string): { start: number; total: number };
  downloadLength(headers: string[], offset: number, total: number): boolean;
  downloadReceived(received: number, bytes: number, total: number): number;
  downloadDisconnected(message: string): boolean;
  feedEnvelope(format: number, key: boolean, payload: boolean, signature: boolean, known: boolean): number;
  noteIndex(notes: { version: string }[], version: string): number;
  locateBundle(staging: string, platform: string, executable: string): { code: number; folder: string; app: string };
  urlAllowed(protocol: string, host: string, credentials: boolean): boolean;
  stagedPlatform(platform: string, executable: boolean, publisher: boolean, developer: boolean): number;
  executableMode(regular: boolean, mode: number, linux: boolean): number;
  carrySandbox(regular: boolean, uid: number, mode: number): boolean;
  sameIdentity(found: string, expected: string): boolean;
  signingFields(text: string, team: string, bundle: string, authority: string): {
    team: string; bundle: string; authority: boolean;
  };
  hasSuffix(path: string, suffix: string): boolean;
  staleParts(names: string[], keep: string, suffix: string): number[];
  redirect(status: number, location: boolean, hop: number, limit: number): number;
  macIdentity(state: {
    signed: boolean; team: string; installedTeam: string; bundle: string; installedBundle: string;
    executable: string; current: string; target: string; feedBundle: string;
  }, allowed: readonly string[]): number;
  feedPlan(facts: FeedFacts, kinds: readonly string[], count: number, width: number): {
    code: number; index: number; changes: boolean;
  };
  buildFlags(build: string, release: number, feed: string, storage: string, limit: number): {
    build: boolean; release: boolean; feed: boolean; storage: boolean;
  };
  updateResume(state: {
    stage: string; fromBuild: string; toBuild: string; appBuild: string;
    resultForJob: boolean; steps: string[]; failed: boolean; swapped: boolean;
  }, active: readonly string[]): number;
  executableChoice(current: string, target: string, foldedCurrent: string, foldedTarget: string, allowed: readonly string[]): number;
  platformKey(platform: string, arch: string, prefix: string, suffix: string, keys: readonly string[]): number;
  newer(channel: string, requested: string, release: number, current: number): boolean;
  themeHeaders: import('../logic/theme-package').ThemeWriter;
  colors(values: string[]): string[];
  blobOrder(requested: string[], available: string[]): number[] | null;
  Sha256: new () => ChunkHasher;
  digestBytes(data: Uint8Array): string;
  receive(status: number, partial: boolean, matches: boolean, restarted: boolean, codes: number[]): number;
  signedBy(key: Buffer, message: Buffer, signature: Buffer): boolean;
  listed(text: string): boolean;
  tar(data: Buffer): { size: number; mode: number; posix: boolean } | null;
  svg: PathReader;
  iconDocuments: NonNullable<PathReader['documents']>;
  iconPaths: NonNullable<PathReader['paths']>;
  ZipReader: new () => {
    read(path: string, linkLimit: number, unixId: number, listing?: string, mac?: boolean, swaps?: number): Promise<ArchiveIndex | null>;
    cancel(): void;
  };
}

let loaded: Assets | null | undefined;
function nativeAssets(): Assets | null {
  if (loaded !== undefined) return loaded;
  try {
    const api = require(join(__dirname, '../documents/native', `assets-${process.platform}-${process.arch}.node`)) as Assets;
    loaded = typeof api.TarReader === 'function'
      && typeof api.streamRange === 'function' && typeof api.themeTarget === 'function'
      && typeof api.sceneProblem === 'function' && typeof api.sameDirectories === 'function'
      && typeof api.storeNotice === 'function' && typeof api.storePlanned === 'function'
      && typeof api.updateName === 'function' && typeof api.updateCancel === 'function'
      && typeof api.measurePaths === 'function' && typeof api.measureMissing === 'function'
      && typeof api.usageSum === 'function' && typeof api.usageLimit === 'function'
      && typeof api.usagePlan === 'function' && typeof api.noticeCompare === 'function'
      && typeof api.noticeBytes === 'function' && typeof api.fontNote === 'function'
      && typeof api.noticeValid === 'function' && typeof api.downloadStart === 'function'
      && typeof api.writeQueue === 'function' && typeof api.sandboxResult === 'function'
      && typeof api.linkMatch === 'function' && typeof api.linkConflict === 'function'
      && typeof api.linkCandidate === 'function' && typeof api.linkExtension === 'function'
      && typeof api.linkLock === 'function' && typeof api.downloadOutcome === 'function'
      && typeof api.winIndex === 'function' && typeof api.winInside === 'function'
      && typeof api.winTargets === 'function' && typeof api.winCandidate === 'function'
      && typeof api.bridgeScript === 'function' && typeof api.pathRecheck === 'function'
      && typeof api.transferIds === 'function' && typeof api.transferChoices === 'function'
      && typeof api.importNames === 'function'
      && typeof api.packageRows === 'function'
      && typeof api.remoteRows === 'function'
      && typeof api.packageAction === 'function' && typeof api.targetRows === 'function'
      && typeof api.assetStart === 'function'
      && typeof api.stagePlan === 'function' && typeof api.sceneRequest === 'function'
      && typeof api.historyNumbers === 'function' && typeof api.historyFit === 'function'
      && typeof api.Transfer === 'function' && typeof api.staleParts === 'function'
      && typeof api.pairEvent === 'function' && typeof api.processStart === 'function'
      && typeof api.sameStart === 'function' && typeof api.claimResult === 'function'
      && typeof api.helperProbe === 'function' && typeof api.lockProbe === 'function'
      && typeof api.lockClock === 'function' && typeof api.releaseStale === 'function'
      && typeof api.staleJob === 'function' && typeof api.installPlace === 'function'
      && typeof api.validMark === 'function' && typeof api.helperKind === 'function'
      && typeof api.launchPid === 'function' && typeof api.handoffRecord === 'function'
      && typeof api.stopHelper === 'function' && typeof api.copyAction === 'function'
      && typeof api.imagePlan === 'function'
      && typeof api.imageOutput === 'function' && typeof api.fontPlan === 'function'
      && typeof api.leadingArgs === 'function' && typeof api.winRows === 'function' && typeof api.winOwner === 'function'
      && typeof api.winIcon === 'function' && typeof api.winPublisher === 'function' && typeof api.replaceInstaller === 'function' && typeof api.otherMac === 'function'
      && typeof api.otherProcesses === 'function' && typeof api.procCandidates === 'function' && typeof api.otherLinux === 'function'
      && typeof api.pairBusy === 'function' && typeof api.pairStart === 'function'
      && typeof api.pairConnection === 'function' && typeof api.pairFailed === 'function' && typeof api.pairPending === 'function'
      && typeof api.transferFailure === 'function' && typeof api.feedEnvelope === 'function'
      && typeof api.downloadRange === 'function' && typeof api.downloadLength === 'function'
      && typeof api.downloadReceived === 'function' && typeof api.downloadDisconnected === 'function'
      && typeof api.noteIndex === 'function' && typeof api.locateBundle === 'function' && typeof api.urlAllowed === 'function' && typeof api.signingFields === 'function'
      && typeof api.stagedPlatform === 'function' && typeof api.executableMode === 'function'
      && typeof api.carrySandbox === 'function' && typeof api.sameIdentity === 'function'
      && typeof api.hasSuffix === 'function' && typeof api.redirect === 'function'
      && typeof api.feedPlan === 'function'
      && typeof api.macIdentity === 'function'
      && typeof api.buildFlags === 'function' && typeof api.updateResume === 'function'
      && typeof api.executableChoice === 'function' && typeof api.platformKey === 'function' && typeof api.newer === 'function'
      && typeof api.colors === 'function' && typeof api.blobOrder === 'function' && typeof api.themeHeaders === 'function'
      && typeof api.iconDocuments === 'function' && typeof api.iconPaths === 'function'
      && typeof api.Sha256 === 'function' && typeof api.digestBytes === 'function'
      && typeof api.PruvCancel === 'function' && typeof api.buildCheck === 'function'
      && typeof api.receive === 'function' && typeof api.digestFile === 'function' && typeof api.osErrorName === 'function' && typeof api.verifyFiles === 'function'
      && typeof api.verifySignature === 'function' && typeof api.signedBy === 'function'
      && typeof api.listed === 'function' && typeof api.themeTail === 'function'
      && typeof api.videoKind === 'function'
      && typeof api.previewRange === 'function' && typeof api.previewContainer === 'function'
      && typeof api.previewUnchanged === 'function' && typeof api.previewMediaSource === 'function'
      && typeof api.previewAudioReadable === 'function' && typeof api.previewMediaHead === 'function'
      && typeof api.previewCanvasParts === 'function' && typeof api.previewCanvasHeaders === 'function'
      && typeof api.previewSameFile === 'function' && typeof api.previewCanvasSpan === 'function'
      && typeof api.previewCanvasHead === 'function' && typeof api.previewGuestHead === 'function'
      && typeof api.previewStyledLength === 'function' && typeof api.previewCanvasSource === 'function'
      && typeof api.previewGuestCanvas === 'function' && typeof api.previewBoardPath === 'function'
      && typeof api.previewBoardHead === 'function' && typeof api.previewThumb === 'function'
      && typeof api.previewEncodedSize === 'function' && typeof api.previewSourceImage === 'function'
      && typeof api.previewThumbnailSource === 'function' && typeof api.previewThumbnailRoute === 'function'
      && typeof api.previewThumbnailFallback === 'function' && typeof api.previewSameSource === 'function'
      && typeof api.previewCover === 'function' && typeof api.previewCacheable === 'function'
      && typeof api.previewSvgBox === 'function' && typeof api.previewViewBox === 'function'
      && typeof api.previewViewFits === 'function' && typeof api.previewFit === 'function'
      && typeof api.previewRetryBox === 'function' && typeof api.previewTransparent === 'function'
      && typeof api.previewPainted === 'function' && typeof api.previewPagePainted === 'function'
      && typeof api.previewBackdrop === 'function' && typeof api.audioArt === 'function'
      && typeof api.mediaRead === 'function' && typeof api.previewImagePath === 'function'
      && typeof api.previewImageSize === 'function' && typeof api.previewImagePng === 'function'
      && typeof api.fontDetails === 'function' && typeof api.tar === 'function'
      && typeof api.svg === 'function' && typeof api.themeMembers === 'function' && typeof api.ZipReader === 'function' ? api : null;
  } catch { loaded = null; }
  return loaded;
}

/** There is no TypeScript fallback. If the module cannot load, stop with this error before performing the operation. */
export function requireAssets(): Assets {
  const api = nativeAssets();
  if (!api) throw new Error(t('desktopSystem.assets.missing'));
  return api;
}

