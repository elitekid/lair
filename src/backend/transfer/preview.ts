import { BOARD_IMAGE_MAX_BYTES, BOARD_MAX_CARDS } from '../../shared/contracts';
import { BOARD_CLIP_BUNDLE_MAX_BYTES } from '../../shared/board-video';
import type { TransferChoice, TransferItemState, TransferPreview, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferManifest } from '../../shared/requests/transfer-package';
import type { SessionStore } from '../store';
import type { RowKind } from '../store-transfer';
import { planFolder } from './folder';
import { copyTitle } from './i18n';
import { previewMcp, type TransferMcpDeps } from './mcp';
import { previewPaneSets, type PaneSetAccess } from './pane-sets';
import { previewSessions, type TransferSessionDeps } from './sessions';
import { planSkills, type TransferSkillDeps } from './skills';

export type TransferStore = Pick<SessionStore, 'directory' | 'transfer' | 'listNotes' | 'readNote' | 'boardList' | 'boardRead' | 'boardGet' | 'boardCardsByIds' | 'boardCreate' | 'boardRename' | 'boardInsertCard'
  | 'withDetails' | 'readDelegationText' | 'readDelegationTask' | 'putDelegationTexts'>;
// Only note and board row states. folder.ts assigns here-newer, here-older, identical or blocked per file.
const choices: Partial<Record<TransferItemState, TransferChoice[]>> & Record<'new' | 'same-name' | 'received' | 'received-changed', TransferChoice[]> = {
  new: ['create', 'skip'], 'same-name': ['copy', 'skip', 'overwrite'],
  received: ['skip', 'copy', 'overwrite'], 'received-changed': ['copy', 'skip', 'overwrite'],
};
/** Preview folder files and links without writing. Resolve target or default to the receiver's working root plus folder name. */
export async function previewFolderPackage(manifest: TransferManifest, packageId: string, totalBytes: number, language: string, workRoot: string, target?: string): Promise<TransferPreview> {
  const plan = await planFolder(manifest, { workRoot, target, computerName: manifest.source.computerName, language });
  return { packageId, kind: 'folder', source: manifest.source, items: plan.items.map(item => item.preview), totalBytes, needsValue: manifest.needsValue,
    folderTarget: plan.target, excluded: manifest.folder?.excluded ?? [], folders: plan.dirs.length };
}
/** Preview skills without writing. Assess each row by looking for matching folder names in the receiver's engine skill directories. */
export async function previewSkillsPackage(manifest: TransferManifest, packageId: string, totalBytes: number, limitBytes: number, deps: Pick<TransferSkillDeps, 'projects' | 'engines' | 'homes'> & Partial<Pick<TransferSkillDeps, 'skills'>>): Promise<TransferPreview> {
  const plan = await planSkills(deps, manifest, limitBytes);
  return { packageId, kind: 'skills', source: manifest.source, items: plan.map(item => item.preview), totalBytes, needsValue: manifest.needsValue,
    excluded: (manifest.skills ?? []).flatMap(skill => skill.excluded.map(item => ({ path: `${skill.folderName}/${item.path}`, reason: item.reason }))) };
}
export function previewPackage(store: TransferStore, manifest: TransferManifest, packageId: string, totalBytes: number, language: string, target?: string, sessions?: TransferSessionDeps, paneSets?: PaneSetAccess, mcp?: Pick<TransferMcpDeps, 'servers' | 'projects'>): TransferPreview {
  if (manifest.kind === 'pane-sets') {
    if (!sessions || !paneSets) throw new Error('transfer-unsupported');
    const { items, projectTargets } = previewPaneSets(store, sessions, paneSets, manifest, language);
    return { packageId, kind: manifest.kind, source: manifest.source, items, totalBytes, needsValue: manifest.needsValue, projectTargets, ...(sessions.trusted() ? {} : { untrusted: true }) };
  }
  if (manifest.kind === 'mcp') {
    if (!mcp) throw new Error('transfer-unsupported');
    return { packageId, kind: manifest.kind, source: manifest.source, items: previewMcp(mcp, manifest, language), totalBytes, needsValue: manifest.needsValue, ...(manifest.excluded?.length ? { excluded: manifest.excluded } : {}) };
  }
  if (manifest.kind === 'sessions') {
    if (!sessions) throw new Error('transfer-unsupported');
    const { items, projectTargets } = previewSessions(store, sessions, manifest, language);
    return { packageId, kind: manifest.kind, source: manifest.source, items, totalBytes, needsValue: manifest.needsValue, projectTargets, ...(sessions.trusted() ? {} : { untrusted: true }) };
  }
  const notes = store.listNotes();
  const boards = store.boardList();
  const board = manifest.boards?.[0];
  const defaultTarget = boards.find(local => local.name === board?.name)?.id ?? 'new';
  const boardTarget = target ?? defaultTarget;
  if (boardTarget !== 'new' && !boards.some(local => local.id === boardTarget)) throw new Error('transfer-missing-target');
  const localCards = boardTarget === 'new' ? [] : store.boardRead(boardTarget)?.cards ?? [];
  function item(kind: RowKind,sourceId: string, title: string, updatedAt: number, bytes: number): TransferPreviewItem {
    const candidates = kind === 'note' ? notes : kind === 'board' ? boards.map(value => ({ ...value, title: value.name })) : localCards.map(value => ({ ...value, title: value.text }));
    const origins = store.transfer.origins(kind, manifest.source.computerId, sourceId);
    const origin = origins.find(value => candidates.some(candidate => candidate.id === value.local_id));
    const existing = origin ? candidates.find(value => value.id === origin.local_id) : kind === 'card' ? undefined : candidates.find(value => value.title === title);
    const state: TransferItemState = origin ? (origin.source_updated_at === updatedAt ? 'received' : 'received-changed') : existing ? 'same-name' : 'new';
    return { key: `${kind}:${sourceId}`, itemKind: kind, title, bytes, updatedAt, state,
      defaultChoice: choices[state][0], choices: [...choices[state]], copyTitle: copyTitle(title, manifest.source.computerName, language),
      ...(existing ? { existing: { id: existing.id, title: existing.title, updatedAt: existing.updatedAt } } : {}) };
  }
  const items: TransferPreviewItem[] = (manifest.notes ?? []).map(note => item('note', note.sourceId, note.title, note.updatedAt, Buffer.byteLength(note.body)));
  if (board) {
    if (board.whole) items.push({ ...item('board', board.sourceId, board.name, Math.max(0, ...board.cards.map(card => card.updatedAt)), 0), cardCount: board.cards.length });
    let available = BOARD_MAX_CARDS - localCards.length;
    for (const card of board.cards) {
      const bytes = card.files.reduce((sum, name) => sum + (manifest.blobs.find(blob => blob.name === name)?.bytes ?? 0), 0);
      const entry = item('card', card.sourceId, card.kind === 'text' ? card.text.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : card.kind, card.updatedAt, bytes);
      const tooLarge = bytes > (card.kind === 'video' ? BOARD_CLIP_BUNDLE_MAX_BYTES : BOARD_IMAGE_MAX_BYTES);
      if (tooLarge || (!entry.existing && available <= 0)) {
        entry.defaultChoice = 'skip';
        entry.choices = ['skip'];
      } else if (!entry.existing) available--;
      items.push(entry);
    }
  }
  return { packageId, kind: manifest.kind, source: manifest.source, items, totalBytes, needsValue: manifest.needsValue,
    ...(board ? { boardTargets: { options: boards.map(local => ({ id: local.id, name: local.name })), defaultTarget } } : {}) };
}
