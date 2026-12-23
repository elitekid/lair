import { basename, isAbsolute, join, resolve } from 'node:path';
import type { AppRequest, Attachment, Session, SessionImageItem, Turn } from '../shared/contracts';
import { fileKind } from '../shared/file-types';
import { findLocalImages } from '../shared/local-images';

type ImageRequest = Extract<AppRequest, { kind: 'session-images' }>;
const legacyImageName = /\.(png|jpe?g|webp|gif)$/i;

/** Resolve the UI's opaque key to a turn only here. Preserve the path portion and recheck against the actual item. */
function turnOfImageKey(session: Session, key: string): Turn | undefined {
  const prefix = `:${session.id}:`;
  if (!key.startsWith(prefix, 1)) return undefined;
  const idAndPath = key.slice(1 + prefix.length);
  if (key[0] === 'a') {
    const hasAttachment = (attachments?: Attachment[]) => attachments?.some(file => file.id === idAndPath && fileKind(file.name) === 'image');
    return session.turns.find(turn => hasAttachment(turn.attachments) || turn.steers?.some(steer => hasAttachment(steer.attachments)));
  }
  const separator = idAndPath.indexOf(':');
  if (separator < 0 || !['v', 'i', 'g', 'r', 'b'].includes(key[0])) return undefined;
  const turnId = idAndPath.slice(0, separator);
  return session.turns.find(turn => turn.id === turnId);
}

/** Return an empty list for an absent requested turn. Return the legacy list only to older clients without selectors. */
export function sessionImages(session: Session, request: ImageRequest, fill: (turns: readonly Turn[]) => Turn[]): SessionImageItem[] {
  if (request.turnId === undefined && request.key === undefined) {
    return collectImages(session, fill(session.turns), true);
  }
  const turn = request.key === undefined
    ? session.turns.find(item => item.id === request.turnId)
    : turnOfImageKey(session, request.key);
  if (!turn) return [];
  const { key } = request;
  const items = collectImages(session, fill([turn]), false, key);
  return key === undefined || items.some(item => item.key === key || item.aliases?.includes(key)) ? items : [];
}

/** For viewed images, keep the last row per path and preserve the remaining order. */
function viewedPaths(turn: Turn, legacy: boolean): string[] {
  const paths = new Set<string>();
  for (const entry of turn.activity ?? []) {
    const path = entry.imagePath;
    if (entry.status !== 'completed' || typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0')) continue;
    if (!legacy) paths.delete(path);
    paths.add(path);
  }
  return [...paths];
}

function collectImages(session: Session, turns: readonly Turn[], legacy: boolean, key?: string): SessionImageItem[] {
  const items: SessionImageItem[] = [];
  const seen = new Set<string>();
  const add = (item: SessionImageItem): void => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    items.push(item);
  };
  const isImage = (name: string) => legacy ? legacyImageName.test(name) : fileKind(name) === 'image';
  const attachmentItem = (kind: 'attachment' | 'steer-attachment', turnId: string, attachment: Attachment, clipId?: string): void => {
    if (!isImage(attachment.name) || (!legacy && attachment.scene?.clipId !== clipId)) return;
    const canSave = attachment.mode === 'copy' || (isAbsolute(attachment.path));
    add({ key: `a:${session.id}:${attachment.id}`, kind, turnId, label: attachment.name,
      target: { sessionId: session.id, turnId, attachmentId: attachment.id }, canSave });
  };
  for (const turn of turns) {
    // Return a video group only for an explicitly selected scene key. Keep scenes out of ordinary photo views.
    const selectedAttachmentId = key?.startsWith('a:') ? key.slice(`a:${session.id}:`.length) : undefined;
    const clipId = selectedAttachmentId === undefined ? undefined : [...(turn.attachments ?? []),
      ...(turn.steers ?? []).flatMap(steer => steer.attachments ?? [])].find(attachment => attachment.id === selectedAttachmentId)?.scene?.clipId;
    for (const attachment of turn.attachments ?? []) attachmentItem('attachment', turn.id, attachment, clipId);
    for (const steer of turn.steers ?? []) {
      for (const attachment of steer.attachments ?? []) attachmentItem('steer-attachment', turn.id, attachment, clipId);
    }

    const paths = [...(turn.checkpoint?.files ?? []).filter(file => file.kind !== 'deleted').map(file => file.path), ...(turn.resultFiles ?? []).map(file => file.path)];
    const turnProject = turn.execution?.projectPath ?? session.projectPath;
    const absolute = (path: string) => isAbsolute(path) ? resolve(path) : join(turnProject, path);
    const legacyResults = legacy ? new Set(paths.filter(path => typeof path === 'string').map(absolute)) : undefined;
    const viewedAliases = new Map<string, string[]>();
    for (const path of viewedPaths(turn, legacy)) {
      const key = `i:${session.id}:${turn.id}:${path}`;
      if (legacyResults) {
        const abs = absolute(path);
        if (legacyResults.has(abs)) {
          viewedAliases.set(abs, [...(viewedAliases.get(abs) ?? []), key]);
          continue;
        }
      }
      add({ key: legacy ? key : `v:${session.id}:${turn.id}:${path}`, kind: legacy ? 'reply-image' : 'viewed-image',
        turnId: turn.id, label: basename(path), target: { sessionId: session.id, turnId: turn.id, replyImage: path },
        canSave: !/^[\\/]{2}/.test(path), ...(legacy ? {} : { aliases: [key] }) });
    }
    if (turn.reply) {
      for (const image of findLocalImages(turn.reply)) {
        const canSave = image.src.length <= 4096 && !/^[\\/]{2}/.test(image.src);
        add({ key: `i:${session.id}:${turn.id}:${image.src}`, kind: legacy ? 'reply-image' : 'answer-image', turnId: turn.id, label: image.alt || basename(image.src),
          target: { sessionId: session.id, turnId: turn.id, replyImage: image.src }, canSave });
      }
    }
    for (const image of turn.generated ?? []) {
      add({ key: `g:${session.id}:${turn.id}:${image.path}`, kind: 'generated', turnId: turn.id, label: basename(image.path),
        target: { sessionId: session.id, turnId: turn.id, generatedPath: image.path }, canSave: true });
    }
    for (const path of paths) {
      if (typeof path !== 'string' || !isImage(path)) continue;
      const aliases = legacy ? viewedAliases.get(absolute(path)) : undefined;
      add({ key: `r:${session.id}:${turn.id}:${path}`, kind: 'result-file', turnId: turn.id, label: basename(path),
        target: { sessionId: session.id, turnId: turn.id, resultPath: path }, canSave: true, ...(aliases ? { aliases } : {}) });
    }
    for (const shot of turn.browser?.captures ?? []) {
      add({ key: `b:${session.id}:${turn.id}:${shot.id}`, kind: 'browser-evidence', turnId: turn.id, label: shot.url,
        capture: { turnId: turn.id, captureId: shot.id }, canSave: false });
    }
  }
  return items;
}
