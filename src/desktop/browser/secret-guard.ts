import type { FrameSend } from './frames';
import { createHmac, randomBytes } from 'node:crypto';

export const FILL_AFTER_EVALUATE = {
  ko: /* i18n-keep: Korean browser protection refusal */ '이 문서에서 AI가 스크립트를 실행했습니다. 페이지를 새로고침한 뒤 저장된 비밀번호나 인증 코드를 다시 채우세요.',
  en: 'An agent ran a script in this document. Reload the page before filling a saved password or verification code.',
} as const;

export const RESTORED_SECRET_DOCUMENT = {
  ko: /* i18n-keep: Korean browser protection refusal */ '캐시에서 되살린 입력칸을 확인할 수 없습니다. 페이지를 새로고침하고 다시 시도하세요.',
  en: 'The protected fields in this restored page could not be identified. Reload the page and try again.',
} as const;

export const EVALUATE_AFTER_FILL = {
  ko: /* i18n-keep: Korean browser protection refusal */ '이 문서에 저장된 비밀번호나 인증 코드를 채웠습니다. 읽기 도구를 사용하거나 새로고침 뒤 스크립트를 실행하세요.',
  en: 'A saved password or verification code was filled in this document. Use the read tool or reload before running a script.',
} as const;

interface Field {
  frameId: string;
  ancestors: readonly string[];
  loaderId: string;
  topFrameId: string;
  topLoaderId: string;
  backendNodeId: number;
  digest: string;
  text: string;
  attempt: string | null;
  releaseCapture?: () => void;
}

const activeLoaders = new WeakMap<object, string>();
const pendingWrites = new WeakMap<object, Promise<unknown>>();
const fields = new WeakMap<object, readonly Field[]>();
const secrets = new WeakMap<object, Set<string>>();
const printing = new WeakSet<object>();
export async function withSecretFreeOutput<T>(tab: object, refused: () => Error, output: () => Promise<T>): Promise<T> {
  if (secretCaptureState(tab) || printing.has(tab)) throw refused();
  printing.add(tab);
  try { return await output(); } finally { printing.delete(tab); }
}

const closedSecrets = new WeakMap<object, Set<string>>();
export function redactSecretText(tab: object, text: string): string {
  const values = secrets.get(tab);
  if (!values) return redactValues(closedSecrets.get(tab), text);
  if (unknownSecretNodes(tab)) return '■';
  return redactValues(values, text);
}

function redactValues(values: ReadonlySet<string> | undefined, text: string): string {
  if (!values?.size || !text) return text;
  let matches: Array<[number, number]> | undefined;
  for (const value of values) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) (matches ??= []).push([at, at + value.length]);
  }
  if (!matches) return text;
  matches.sort((a, b) => a[0] - b[0]);
  let result = '', end = 0;
  for (const [start, stop] of matches) {
    if (start >= end) result += text.slice(end, start) + '■';
    end = Math.max(end, stop);
  }
  return result + text.slice(end);
}

const recentSecrets = new WeakMap<object, Set<string>>();
const documentOrigins = new WeakMap<object, string>();
export const secretTextValues = (tab: object): readonly string[] => [...(secrets.get(tab) ?? [])];
export function redactNetworkSecretText(tab: object, text: string): string {
  return redactValues(recentSecrets.get(tab), redactSecretText(tab, text));
}
const unchangedText = (text: string): string => text;
export function networkSecretRedactor(tab: object): (text: string) => string {
  const current = secrets.get(tab);
  const recent = recentSecrets.get(tab);
  const closed = closedSecrets.get(tab);
  if (!current && !recent && !closed) return unchangedText;
  if (unknownSecretNodes(tab)) return () => '■';
  return text => redactValues(closed, redactValues(recent, redactValues(current, text)));
}

function rebuildSecrets(tab: object): void {
  const current = secretCaptureNodes(tab);
  if (!current.length) secrets.delete(tab);
  else secrets.set(tab, new Set(current.map(field => field.text).filter(text => text.length > 2)));
}

const evaluated = new WeakSet<object>();
// Chromium can restore scripts and input values from the back/forward cache.
// Discard nodes and fingerprints on navigation. Require a reload if the restored document's origin is unknown.
const previouslyFilled = new WeakSet<object>();
const previouslyEvaluated = new WeakSet<object>();
const revisions = new WeakMap<object, number>();
const fingerprintKey = randomBytes(32);
const fingerprint = (value: string): string => createHmac('sha256', fingerprintKey).update(value, 'utf16le').digest('hex');
const empty: readonly Field[] = [];
export const secretRevision = (tab: object): number => revisions.get(tab) ?? 0;
export const secretCaptureNodes = (tab: object): readonly Field[] => fields.get(tab) ?? empty;
export const secretCaptureState = (tab: object): object | undefined => secrets.get(tab);
export const evaluatedDocument = (tab: object): boolean => evaluated.has(tab);

export function beginSecretAwareEvaluate(tab: object): boolean {
  // The main world can also access same-origin child frames.
  if (secrets.has(tab)) return false;
  evaluated.add(tab);
  previouslyEvaluated.add(tab);
  return true;
}

export async function settleSecretWrite<T>(tab: object, command: Promise<T>): Promise<T> {
  pendingWrites.set(tab, command);
  try {
    return await command;
  } finally {
    if (pendingWrites.get(tab) === command) pendingWrites.delete(tab);
  }
}

export function recordSecret(tab: object, frame: Pick<Field, 'frameId' | 'loaderId' | 'topFrameId' | 'topLoaderId'> & { origin?: string; crossTopOrigin?: string },
  backendNodeId: number, text: string, attempt: string | null, wholeText = text, frameTree: readonly { id: string; parentId: string | null }[] = []): boolean {
  if (printing.has(tab) || evaluated.has(tab) || unknownSecretNodes(tab)) return false;
  previouslyFilled.add(tab);
  if (frame.crossTopOrigin ?? frame.origin) documentOrigins.set(tab, (frame.crossTopOrigin ?? frame.origin)!);
  activeLoaders.set(tab, frame.topLoaderId);
  for (const field of secretCaptureNodes(tab)) {
    if (field.backendNodeId === backendNodeId) forgetSecretNode(tab, field);
  }
  const ancestors: string[] = [];
  let parent = frameTree.find(item => item.id === frame.frameId)?.parentId;
  while (parent && !ancestors.includes(parent)) {
    ancestors.push(parent);
    parent = frameTree.find(item => item.id === parent)?.parentId;
  }
  const remaining = secretCaptureNodes(tab);
  fields.set(tab, [...remaining, { frameId: frame.frameId, loaderId: frame.loaderId, topFrameId: frame.topFrameId, topLoaderId: frame.topLoaderId,
    backendNodeId, ancestors, digest: fingerprint(text), text: wholeText, attempt }]);
  rebuildSecrets(tab);
  revisions.set(tab, secretRevision(tab) + 1);
  return true;
}

function resetDocument(tab: object): void {
  releaseSecretCaptureHandles(tab);
  fields.delete(tab);
  if (secrets.delete(tab)) revisions.set(tab, secretRevision(tab) + 1);
  evaluated.delete(tab);
}

/** When closed is true, retain current and recent secrets solely to redact close results and late logs. */
export function forgetSecretDocument(tab: object, closed = false): void {
  if (closed) {
    const kept = new Set([...(secrets.get(tab) ?? []), ...(recentSecrets.get(tab) ?? []), ...(closedSecrets.get(tab) ?? [])]);
    if (kept.size) closedSecrets.set(tab, kept);
  }
  resetDocument(tab);
  recentSecrets.delete(tab);
  documentOrigins.delete(tab);
  activeLoaders.delete(tab);
  previouslyFilled.delete(tab);
  previouslyEvaluated.delete(tab);
}

export function navigateSecretDocument(tab: object, restored: boolean, loader: string, url?: string): void {
  if (!restored && loader && activeLoaders.get(tab) === loader) return;
  let origin = '';
  try { origin = new URL(url ?? '').origin; } catch { /* Skip storage for unknown origins. */ }
  const previousOrigin = documentOrigins.get(tab);
  if (!origin || origin === 'null' || previousOrigin !== origin) recentSecrets.delete(tab);
  else if (secrets.get(tab)?.size) recentSecrets.set(tab, new Set(secrets.get(tab)));
  documentOrigins.set(tab, origin);
  resetDocument(tab);
  activeLoaders.set(tab, loader);
  if (!restored) return;
  if (previouslyEvaluated.has(tab)) evaluated.add(tab);
  if (previouslyFilled.has(tab)) {
    secrets.set(tab, new Set());
    fields.set(tab, empty);
    revisions.set(tab, secretRevision(tab) + 1);
  }
}

export function unknownSecretNodes(tab: object): boolean {
  return fields.get(tab) === empty;
}

export function releaseSecretCaptureHandles(tab: object): void {
  for (const field of secretCaptureNodes(tab)) field.releaseCapture?.();
}

export function forgetSecretFrame(tab: object, id: string, loader?: string): void {
  for (const field of secretCaptureNodes(tab)) {
    if (field.frameId === id ? field.loaderId !== loader : field.ancestors.includes(id)) forgetSecretNode(tab, field);
  }
}

export function forgetSecretNode(tab: object, field: Field): void {
  const current = fields.get(tab);
  if (!current?.includes(field)) return;
  field.releaseCapture?.();
  fields.set(tab, current.filter(item => item !== field));
  rebuildSecrets(tab);
  revisions.set(tab, secretRevision(tab) + 1);
}

interface FrameTree { frame: { id: string; loaderId: string }; childFrames?: FrameTree[] }

export async function captureFrameTree(send: FrameSend): Promise<FrameTree> {
  const { frameTree } = await send('Page.getFrameTree', {});
  if (!frameTree?.frame) throw new Error('SECRET_FRAME_UNAVAILABLE');
  return frameTree;
}

// A resolveNode failure alone cannot establish that the node is gone.
export async function resolveSecretNode(tab: object, field: Field, send: FrameSend, executionContextId: number, objectGroup?: string): Promise<string | null> {
  if (!Number.isSafeInteger(executionContextId) || executionContextId <= 0) throw new Error('SECRET_CONTEXT_UNAVAILABLE');
  try {
    const resolved = await send('DOM.resolveNode', { backendNodeId: field.backendNodeId, executionContextId, objectGroup });
    if (typeof resolved.object?.objectId === 'string') return resolved.object.objectId;
  } catch { /* Recheck the node ID in the current document. */ }
  await send('DOM.getDocument', { depth: 0 });
  const pushed = await send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [field.backendNodeId] });
  if (pushed.nodeIds?.[0] !== 0) throw new Error('SECRET_NODE_UNAVAILABLE');
  forgetSecretNode(tab, field);
  return null;
}

function sameFrame(tree: FrameTree, field: Field): boolean {
  if (tree.frame.id === field.frameId) return tree.frame.loaderId === field.loaderId;
  return tree.childFrames?.some(child => sameFrame(child, field)) ?? false;
}

// Read plaintext transiently for comparison only. Skip writing if a human edited it between commands.
// Drop cleared nodes along with their plaintext records.
export async function clearAttemptSecrets(tab: object, send: FrameSend, attempt?: string): Promise<void> {
  const pending = pendingWrites.get(tab);
  const records = secretCaptureNodes(tab).filter(field => field.attempt !== null && (attempt === undefined || attempt === field.attempt));
  if (!records.length) return;
  if (pending) await pending.catch(() => undefined);
  const tree = await captureFrameTree(send).catch(() => null);
  if (!tree) return;
  for (const field of records) {
    if (tree.frame.id !== field.topFrameId || tree.frame.loaderId !== field.topLoaderId || !sameFrame(tree, field)) continue;
    let objectId: string | undefined;
    try {
      const world = await send('Page.createIsolatedWorld', { frameId: field.frameId, worldName: 'lair-fill' });
      if (typeof world.executionContextId !== 'number') continue;
      objectId = await resolveSecretNode(tab, field, send, world.executionContextId) ?? undefined;
      if (!objectId) continue;
      const current = await send('Runtime.callFunctionOn', { objectId, returnByValue: true,
        functionDeclaration: 'function () { if (!this.isConnected) return null; if (this.ownerDocument === document) return this.value; }' });
      const value = current.result?.value;
      if (!current.exceptionDetails && value === null) forgetSecretNode(tab, field);
      if (typeof value !== 'string' || !secretCaptureNodes(tab).includes(field)) continue;
      if (fingerprint(value) !== field.digest) {
        forgetSecretNode(tab, field);
        continue;
      }
      const cleared = await send('Runtime.callFunctionOn', { objectId, arguments: [{ value }], returnByValue: true,
        functionDeclaration: `function (expected) {
          if (!this.isConnected || this.ownerDocument !== document || this.value !== expected) return;
          this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return this.value === '';
        }` });
      if (cleared.result?.value === true && secretCaptureNodes(tab).includes(field)) {
        forgetSecretNode(tab, field);
        revisions.set(tab, secretRevision(tab) + 1);
      }
      field.attempt = null;
    } catch { /* Leave moved or detached nodes untouched and retain protection records. */ }
    finally {
      if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }
}

export async function markMarkdownFields(tab: object, send: FrameSend): Promise<void> {
  for (const field of secretCaptureNodes(tab)) {
    const world = await send('Page.createIsolatedWorld', { frameId: field.frameId, worldName: 'lair-agent' });
    const objectId = await resolveSecretNode(tab, field, send, world.executionContextId);
    if (!objectId) continue;
    try {
      const marked = await send('Runtime.callFunctionOn', { objectId, returnByValue: true,
        functionDeclaration: 'function () { this.lairProtectedRevision = arguments[0]; return this.isConnected; }',
        arguments: [{ value: secretRevision(tab) }] });
      if (marked.exceptionDetails) throw new Error('SECRET_NODE_UNAVAILABLE');
      if (marked.result?.value === false) forgetSecretNode(tab, field);
    } finally {
      await send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }
}
