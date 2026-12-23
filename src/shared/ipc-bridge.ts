// Derive window IPC argument and return types from the renderer API (LairBridge).
// Isolate contract-dependent types here to avoid a cycle from remote shared modules through ipc-channels.ts and contracts back to remote modules.
import type { LairBridge } from './contracts';
import type { IpcChannel } from './ipc-channels';

// Map request channels to top-level LairBridge methods only when preload forwards arguments in order and returns results unchanged.
// Exclude overloaded request methods, nested objects, local-only properties and methods that group or validate arguments.
type BridgeMap<T extends { [C in IpcChannel]?: keyof LairBridge }> = T;
export type IpcBridgeMethods = BridgeMap<{
  'lair:ui-language-set': 'setUiLanguage';
  'lair:choose-folder': 'chooseFolder';
  'lair:choose-engine-binary': 'chooseEngineBinary';
  'lair:choose-files': 'chooseFiles';
  'lair:paste-image': 'pasteImage';
  'lair:stage-files': 'stageFiles';
  'lair:attach-text': 'attachText';
  'lair:save-draft': 'saveDraft';
  'lair:notes-list': 'listNotes';
  'lair:note-read': 'readNote';
  'lair:note-save': 'saveNote';
  'lair:note-delete': 'deleteNote';
  'lair:notes-search': 'searchNotes';
  'lair:note-export': 'exportNote';
  'lair:boards-list': 'listBoards';
  'lair:board-read': 'readBoard';
  'lair:board-create': 'createBoard';
  'lair:board-rename': 'renameBoard';
  'lair:board-duplicate': 'duplicateBoard';
  'lair:board-delete': 'deleteBoard';
  'lair:board-add-text': 'addBoardText';
  'lair:board-add-image': 'addBoardImage';
  'lair:board-move': 'moveBoardCards';
  'lair:board-save-text': 'saveBoardText';
  'lair:board-delete-cards': 'deleteBoardCards';
  'lair:board-restore-cards': 'restoreBoardCards';
  'lair:board-transfer': 'transferBoardCards';
  'lair:board-attach': 'boardAttach';
  'lair:board-attach-image': 'boardAttachImage';
  'lair:preview-file': 'previewFile';
  'lair:file-thumbnail': 'fileThumbnail';
  'lair:file-info': 'fileInfo';
  'lair:file-media': 'fileMedia';
  'lair:file-audio-data': 'fileAudioData';
  'lair:file-canvas': 'fileCanvas';
  'lair:canvas-internet': 'setCanvasInternet';
  'lair:read-handoff': 'readHandoff';
  'lair:read-compaction': 'readCompaction';
  'lair:read-rule-file': 'readRuleFile';
  'lair:write-rule-file': 'writeRuleFile';
  'lair:common-rules': 'commonRules';
  'lair:memory': 'memory';
  'lair:common-memory': 'commonMemory';
  'lair:project-rules': 'projectRules';
  'lair:changes': 'changes';
  'lair:editors': 'editors';
  'lair:open-in-editor': 'openInEditor';
  'lair:project-files': 'projectFiles';
  'lair:read-delegation': 'readDelegation';
  'lair:read-delivery': 'readDelivery';
  'lair:search-sessions': 'searchSessions';
  'lair:find-in-session': 'findInSession';
  'lair:save-file-copy': 'saveFileCopy';
  'lair:copy-image': 'copyImage';
  'lair:copy-capture': 'copyCapture';
  'lair:save-capture': 'saveCapture';
  'lair:save-version-copy': 'saveVersionCopy';
  'lair:export-session': 'exportSession';
  'lair:delegation-export': 'exportDelegation';
  'lair:build-diagnostics': 'buildDiagnostics';
  'lair:save-diagnostics': 'saveDiagnostics';
  'lair:records': 'records';
  'lair:copy-text': 'copyText';
  'lair:list-workspace-files': 'listWorkspaceFiles';
  'lair:watch-workspace': 'watchWorkspace';
  'lair:watch-file': 'watchFile';
  'lair:list-session-files': 'listSessionFiles';
  'lair:remove-unused-files': 'removeUnusedFiles';
  'lair:list-restore-leftovers': 'listRestoreLeftovers';
  'lair:remove-restore-leftover': 'removeRestoreLeftover';
  'lair:list-file-sessions': 'listFileSessions';
  'lair:attach-workspace-files': 'attachWorkspaceFiles';
  'lair:list-folder': 'listFolder';
  'lair:attach-folder-files': 'attachFolderFiles';
  'lair:session-state': 'sessionState';
  'lair:session-turns': 'sessionTurns';
  'lair:restart': 'restart';
}>;

type BridgeFunction<C extends keyof IpcBridgeMethods> = Extract<LairBridge[IpcBridgeMethods[C]], (...args: any[]) => any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type IpcArgs<C extends IpcChannel> = C extends keyof IpcBridgeMethods ? Parameters<BridgeFunction<C>> : unknown[];
export type IpcResult<C extends IpcChannel> = C extends keyof IpcBridgeMethods ? ReturnType<BridgeFunction<C>> : Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
