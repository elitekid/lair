// File checks, copies and small writes of native/checkpoints/{copies,fileread,filewrite,answers}.pruv. Callers keep records, scope checks and messages.
import type { BigIntStats } from 'node:fs';
import { wire, WireError } from '../shared/i18n/wire';
import { checkpoints, platformCode, writeIoError } from './checkpoint-native';

interface Stop { cancel(): void }
interface FileId { devHi: number; devLo: number; inoHi: number; inoLo: number }
/** call names the failed system call when the failure keeps its operating system code. */
interface Fault { call: string; at: string }
interface Failed { code: number; why: Fault }

/** Result codes with their own message. Other codes follow fileError. */
export const FILE_CODE = {
  directory: 13, limit: 17, changed: 24, storageMoved: 51, place: 55, notFile: 56, noLink: 58, bytes: 59, shape: 60, notImage: 61, notEmpty: 62, extra: 63, name: 64,
  noWrite: 70, again: 71, parent: 72, denied: 73, exists: 74, workFolder: 75, names: 76,
} as const;

const NO_BYTES = Buffer.alloc(0);

interface CopyAsk {
  storage: string; keep: FileId; platform: number; session: string; id: string; name: string; temp: string;
  source: string; direct: boolean; data: Buffer; size: number; sha: string;
}
interface CopyReply extends Failed { opened: boolean; size: number; sha: string; folder: FileId; file: FileId }
interface StoredAsk { storage: string; keep: FileId; platform: number; session: string; id: string; named: boolean; name: string; dropSession: boolean }
interface StoredReply extends Failed { name: string; path: string; size: number; ms: number; sha: string }
interface ReadAsk {
  path: string; platform: number; storage: string; keep: FileId; size: number; sha: string;
  hash: boolean; image: boolean; head: boolean; plan: number; limit: number; doc: number;
}
interface ReadReply extends Failed, FileId {
  size: number; sha: string; mt: number; mr: number; image: number; media: number; head: Buffer; kind: number; data: Buffer; start: number;
}
interface RuleWrite extends FileId {
  path: string; temp: string; platform: number; create: boolean; data: Buffer; mode: number; size: number; mt: number; mr: number; ct: number; cr: number;
}
interface FileWritten extends Failed { name: string; path: string }
interface FilesNative {
  PruvCancel: new () => Stop;
  attachCopy(flag: Stop, ask: CopyAsk): Promise<CopyReply>;
  attachLink(flag: Stop, ask: CopyAsk): Promise<CopyReply>;
  attachDiscard(flag: Stop, ask: { storage: string; keep: FileId; platform: number; folders: string[]; files: string[]; ids: number[] }): Promise<number>;
  attachList(flag: Stop, ask: { storage: string; keep: FileId; platform: number }): Promise<Failed & { sessions: string[]; ids: string[] }>;
  attachInspect(flag: Stop, ask: { storage: string; platform: number; sessions: string[]; ids: string[] }): Promise<{
    picks: Float64Array; names: string[]; paths: string[]; sizes: Float64Array; times: Float64Array;
  }>;
  attachDescribe(flag: Stop, ask: StoredAsk): Promise<StoredReply>;
  attachRemove(flag: Stop, ask: StoredAsk): Promise<StoredReply>;
  fileRead(flag: Stop, ask: ReadAsk): Promise<ReadReply>;
  ruleWrite(flag: Stop, ask: RuleWrite): Promise<FileWritten>;
  newFile(flag: Stop, ask: { folder: string; trusted: string; name: string; platform: number; data: Buffer }): Promise<FileWritten>;
  memoryList(flag: Stop, ask: { path: string; platform: number; locale: string }): Promise<{
    code: number; present: boolean; names: string[]; kinds: string[]; notes: string[]; sizes: Float64Array; times: Float64Array; call: string; at: string;
  }>;
  linkedImage(root: string, path: string, platform: number, strict: boolean): { code: number; location: number; real: string; size: number; image: number; head: Buffer };
  imageKind(head: Buffer): number;
  answerWrite(folder: string, name: string, tempName: string, data: Buffer, platform: number): Failed;
  answerRead(folder: string, name: string, platform: number): Buffer;
  answerRemove(folder: string, name: string, platform: number): number;
  answerList(folder: string, platform: number): string[];
  answerTakes(status: string, byExit: boolean, hasResult: boolean, delivered: boolean): boolean;
  answerSettled(status: string): boolean;
}

const native = (): FilesNative => checkpoints() as unknown as FilesNative;
const stop = () => new (native().PruvCancel)();
const platform = () => platformCode(process.platform);
const viewOf = (bytes: Uint8Array): Buffer => Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The error for a native code. Failures with a system call keep the Node error shape. */
export function fileError({ code, why }: Failed): Error {
  if (why.call) return writeIoError(code === FILE_CODE.notEmpty ? { os: 0, errorName: 'ENOTEMPTY' } : code, why.call, why.at);
  switch (code) {
    case 3: return new WireError(wire('wireWork.file.missing'));
    case 5: case 6: return new WireError(wire('wireWork.file.noPermission'));
    case 10: return new WireError(wire('wireWork.file.pathRequired'));
    case 11: return new WireError(wire('wireWork.file.link'));
    case 12: return new WireError(wire('wireWork.file.caseMismatch'));
    case FILE_CODE.directory: return new WireError(wire('wireWork.file.directory'));
    case 14: return new WireError(wire('wireWork.file.notFile'));
    case 15: return new WireError(wire('wireWork.file.changedWhileChecking'));
    case 16: return new WireError(wire('wireWork.file.sizeUnknown'), '파일 크기를 정확히 확인할 수 없어.');
    case FILE_CODE.limit: return new WireError(wire('wireWork.preview.limitExceeded'), '미리보기 크기 한도를 넘었어.');
    case 18: return new WireError(wire('wireWork.preview.sizeChanged'), '미리보기를 읽는 동안 파일 크기가 바뀌었어.');
    case 23: return new WireError(wire('wireWork.attach.sizeChanged'), '읽는 동안 파일 크기가 바뀌었어. 다시 선택해 줘.');
    case FILE_CODE.changed: return new WireError(wire('wireWork.file.copyChanged'));
    case 50: return new WireError(wire('wireWork.file.storageFolderChanged'));
    case FILE_CODE.storageMoved: return new WireError(wire('wireWork.file.storageMoved'));
    case 52: return new WireError(wire('wireWork.attach.storageMovedBeforeOpen'), '첨부 사본을 열기 전에 보관 경로가 바뀌었어.');
    case 53: return new WireError(wire('wireWork.attach.storageMovedWhileCopy'), '첨부 보관 위치가 복사 중 바뀌었어.');
    case 54: return new WireError(wire('wireWork.attach.copyPathChanged'), '첨부 사본의 경로가 바뀌었어.');
    case FILE_CODE.place: return new WireError(wire('wireWork.attach.storagePathChanged'), '첨부 보관 경로가 바뀌었어.');
    case FILE_CODE.notFile: return new WireError(wire('wireWork.attach.copyNotFile'), '첨부 사본이 일반 파일이 아니야.');
    default: return writeIoError(code, 'open', why.at);
  }
}

const halves = (value: bigint): [number, number] => [Number(value >> 32n), Number(value & 0xffffffffn)];
const fileId = (info: BigIntStats): FileId => {
  const [devHi, devLo] = halves(BigInt.asUintN(64, info.dev)), [inoHi, inoLo] = halves(BigInt.asUintN(64, info.ino));
  return { devHi, devLo, inoHi, inoLo };
};
const joined = (high: number, low: number) => BigInt(high) << 32n | BigInt(low);

/** The attachment store folder and its identity at start. */
export interface FileStore { storage: string; keep: FileId }
export const fileStore = (storage: string, info: BigIntStats): FileStore => ({ storage, keep: fileId(info) });

/** A copy made by this process, for removal when a later step fails. */
export interface MadeCopy { folder: string; file: string; ids: number[] }
export interface CopyTarget { session: string; id: string; name: string; temp: string }
const listed = (id: FileId) => [id.devHi, id.devLo, id.inoHi, id.inoLo];
export const copyIds = (reply: { folder: FileId; file: FileId }) => [...listed(reply.folder), ...listed(reply.file)];

/** Copy a file, or bytes held in memory. expected names the size and hash a stored source must still have. */
export function attachCopyNative(store: FileStore, target: CopyTarget, source: string | Uint8Array, expected?: { size: number; sha256: string }) {
  const direct = typeof source !== 'string';
  return native().attachCopy(stop(), { ...store, ...target, platform: platform(), source: direct ? '' : source, direct,
    data: direct ? viewOf(source) : NO_BYTES, size: expected?.size ?? -1, sha: expected?.sha256 ?? '' });
}
export function attachLinkNative(store: FileStore, target: CopyTarget, source: string, size: number) {
  return native().attachLink(stop(), { ...store, ...target, platform: platform(), source, direct: false, data: NO_BYTES, size, sha: '' });
}
export async function attachDiscardNative(store: FileStore, copies: readonly MadeCopy[]): Promise<void> {
  if (!copies.length) return;
  await native().attachDiscard(stop(), { ...store, platform: platform(), folders: copies.map(copy => copy.folder), files: copies.map(copy => copy.file), ids: copies.flatMap(copy => copy.ids) });
}
export const attachListNative = (store: FileStore) => native().attachList(stop(), { ...store, platform: platform() });
export const attachInspectNative = (store: FileStore, sessions: string[], ids: string[]) =>
  native().attachInspect(stop(), { storage: store.storage, platform: platform(), sessions, ids });
export const attachDescribeNative = (store: FileStore, session: string, id: string) =>
  native().attachDescribe(stop(), { ...store, platform: platform(), session, id, named: false, name: '', dropSession: false });
export const attachRemoveNative = (store: FileStore, session: string, id: string, name: string | null, dropSession: boolean) =>
  native().attachRemove(stop(), { ...store, platform: platform(), session, id, named: name !== null, name: name ?? '', dropSession });

/** plan: preview reads by content, image reads raster bytes up to limit, whole refuses a file over limit. doc: see ReadAsk in fileread.pruv. */
export interface FileReadOptions {
  store?: FileStore; expected?: { size: number; sha256: string }; hash?: boolean; image?: boolean; head?: boolean;
  plan?: 'preview' | 'image' | 'whole'; limit?: number; doc?: number;
}
const PLANS = { preview: 1, image: 2, whole: 3 } as const;
/** Media kinds of ReadResult by code. */
export const FILE_MEDIA = [null, 'image', 'audio', 'video', 'pdf'] as const;
/** ReadResult.kind: how a preview body came back. */
export const FILE_BODY = { none: 0, text: 1, largeText: 2, bytes: 3, imageTooBig: 4 } as const;
export type FileContent = Omit<ReadReply, keyof FileId | 'mt' | 'mr'> & { file: string; modified: string; modifiedMs: number };

export async function fileReadNative(path: string, options: FileReadOptions = {}): Promise<FileContent> {
  const none: FileId = { devHi: 0, devLo: 0, inoHi: 0, inoLo: 0 };
  const { devHi, devLo, inoHi, inoLo, mt, mr, ...out } = await native().fileRead(stop(), {
    path, platform: platform(), storage: options.store?.storage ?? '', keep: options.store?.keep ?? none,
    size: options.expected?.size ?? -1, sha: options.expected?.sha256 ?? '', hash: options.hash === true, image: options.image === true,
    head: options.head === true, plan: options.plan ? PLANS[options.plan] : 0, limit: options.limit ?? 0, doc: options.doc ?? 0,
  });
  const modified = BigInt(mt) * 1000000000n + BigInt(mr);
  return { ...out, file: `${joined(devHi, devLo)}:${joined(inoHi, inoLo)}`, modified: String(modified),
    modifiedMs: Number((modified - (modified % 1000000n + 1000000n) % 1000000n) / 1000000n) };
}

/** Replace the version described by initial, or create a missing file without it. */
export function ruleWriteNative(path: string, temp: string, data: Buffer, initial?: BigIntStats) {
  const parts = (ns: bigint): [number, number] => [Number(ns / 1000000000n), Number(ns % 1000000000n)];
  const [mt, mr] = parts(initial?.mtimeNs ?? 0n), [ct, cr] = parts(initial?.ctimeNs ?? 0n);
  return native().ruleWrite(stop(), { path, temp, platform: platform(), create: !initial, data, mode: Number(initial?.mode ?? 0n), size: Number(initial?.size ?? 0n),
    ...(initial ? fileId(initial) : { devHi: 0, devLo: 0, inoHi: 0, inoLo: 0 }), mt, mr, ct, cr });
}
export const newFileNative = (folder: string, trusted: string, name: string, data: Uint8Array) =>
  native().newFile(stop(), { folder, trusted, name, platform: platform(), data: viewOf(data) });

const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
export const memoryListNative = (path: string) => native().memoryList(stop(), { path, platform: platform(), locale });

/** strict keeps the resolved file inside root. */
export const linkedImageNative = (root: string, path: string, strict: boolean) => native().linkedImage(root, path, platform(), strict);
const IMAGE_TYPES = [undefined, 'image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const imageTypeOf = (kind: number): string | undefined => IMAGE_TYPES[kind];
export const imageTypeNative = (head: Buffer): string | undefined => IMAGE_TYPES[native().imageKind(head)];

export const answerWriteNative = (folder: string, name: string, tempName: string, data: Buffer) => native().answerWrite(folder, name, tempName, data, platform());
export const answerReadNative = (folder: string, name: string) => native().answerRead(folder, name, platform());
export const answerRemoveNative = (folder: string, name: string) => native().answerRemove(folder, name, platform());
export const answerListNative = (folder: string) => native().answerList(folder, platform());
export const answerTakesNative = (status: string, byExit: boolean, hasResult: boolean, delivered: boolean) => native().answerTakes(status, byExit, hasResult, delivered);
export const answerSettledNative = (status: string) => native().answerSettled(status);
