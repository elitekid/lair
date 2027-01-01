import type { BoardClipFrame, BoardClipHeader, BoardClipInfo } from '../shared/board-video';
import { storeNative } from './store-native';

export interface MediaStatus { code: number; why: { call: string; at: string }; dest: string }
export interface MediaStop { cancel(): void }
interface Names { original: string; thumb: string; webm: string; mp4: string; frames: string[] }
interface Limits { bytes: number; side: number; pixels: number }
interface ImageSize { status: MediaStatus; width: number; height: number; bytes: number }
interface Claims { hasWidth: boolean; width: number; hasHeight: boolean; height: number }
interface WriteImage { root: string; dir: string; incoming: string; original: string; thumb: string; temp: string; preview: string }
interface ClipLimits {
  bundle: number; header: number; side: number; duration: number; slack: number; poster: number; video: number;
  frame: number; count: number; chunk: number; kinds: readonly string[]; sources: readonly BoardClipHeader['source'][];
}
interface Clip {
  status: MediaStatus; info: BoardClipInfo; width: number; height: number; source: BoardClipHeader['source']; videoBytes: number;
}
interface MediaCard {
  id: string; kind: string; version: string; hasThumb: boolean; width: number; height: number;
  hasClip: boolean; mime: string; duration: number; frames: BoardClipFrame[];
}
interface Duplicate { status: MediaStatus; created: string[]; copied: { index: number; hasThumb: boolean }[] }
interface Plan {
  status: MediaStatus;
  items: { cardId: string; path: string; index: number }[];
  skipped: { index: number; reason: 'missing' | 'limit' | 'too-large' }[];
  clips: { cardId: string; durationMs: number; total: number }[];
}

interface Native {
  PruvCancel: new () => MediaStop;
  bmIncomingName(name: string, clip: boolean): boolean;
  bmPng(head: Buffer, count: number, limits: Limits): ImageSize;
  bmIncomingPng(root: string, path: string, claims: Claims, limits: Limits): Promise<ImageSize>;
  bmThumbValid(head: Buffer, count: number, limit: number): boolean;
  bmWriteImage(q: WriteImage, data: Buffer, thumb: Buffer): Promise<MediaStatus>;
  bmSetThumb(root: string, dir: string, temp: string, name: string, data: Buffer): Promise<MediaStatus>;
  bmClipFolders(root: string, path: string): Promise<MediaStatus>;
  bmUnpackClip(root: string, path: string, dir: string, names: Names, limits: ClipLimits): Promise<Clip>;
  bmDuplicate(flag: MediaStop, root: string, cards: MediaCard[], ids: string[], names: Names): Promise<Duplicate>;
  bmAttach(root: string, cards: MediaCard[], names: Names, limits: Limits, room: number): Promise<Plan>;
  bmCleanup(dirs: string[], incoming: string): Promise<boolean>;
  bmPurge(dir: string): Promise<MediaStatus>;
  bmSweepIncoming(flag: MediaStop, dir: string, stale: number): Promise<boolean>;
  bmSweepFrames(root: string, now: number, keep: number): Promise<boolean>;
}

export const boardMedia = () => storeNative<Native>();
