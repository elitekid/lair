// Bind Lair's account and child-process APIs once. Load the platform reader
// lazily from the same documents directory in server and desktop bundles.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../../native/engine-import/host.cjs';
import { LAST_PLAN_LIMITS } from '../shared/engine-import';
import { threadFields } from './live-copies';
import { accountHome } from './accounts';
import { childEnvironment, findCodex } from './codex-engine';
import { codexAccountFolder, hostCodexHome, prepareCodexAccount } from './codex-home';
import { spawnEngine } from './engine-children';
import { systemTaskkillPath } from './windows-system';

const host = createHost({
  load: () => require(join(__dirname, '../documents/engine-import.cjs')),
  planLimits: LAST_PLAN_LIMITS, homedir, accountHome, childEnvironment, findCodex,
  codexAccountFolder, hostCodexHome, prepareCodexAccount, spawnEngine, systemTaskkillPath,
});

export const {
  EngineImportError, IMPORT_LIMITS, NAME_PREFIX, importSources, findSource, makeCodexRunDeps,
  listExternal, readExternal, copyGrokSession, grokLoadCheck,
  removeGrokCopy, scanCodexPages, claudeProjectName,
  qwenGlobalDir, qwenRuntimeDir, qwenProjectName, validThread, folderKey, isoOf, mapLimit, record, str,
  createScanner, scanRows, createScanBoard, createSuggested, readScanGuides, inspectFolder, warmReader,
} = host;

// Keep the host's batching and early exit without loading lazy turns.
function* bindingRows(sessions) {
  for (const { id, engine, terminal, temporary } of sessions) {
    if (!temporary) yield { id, engine, terminal, ...threadFields({ id }) };
  }
}

export function boundSessionIndex(sessions, isTemporary, target) {
  return host.boundSessionIndex(bindingRows(sessions), isTemporary, target);
}

export function boundThreadIndex(sessions, isTemporary) {
  return host.boundThreadIndex(bindingRows(sessions), isTemporary);
}
