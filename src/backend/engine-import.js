// Bind Lair's account and child-process APIs once. Load the platform reader
// lazily from the same documents directory in server and desktop bundles.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../../native/engine-import/host.cjs';
import { LAST_PLAN_LIMITS } from '../shared/engine-import';
import { accountHome } from './accounts';
import { childEnvironment, findCodex } from './codex-engine';
import { codexAccountFolder, hostCodexHome, prepareCodexAccount } from './codex-home';
import { spawnEngine } from './engine-children';
import { systemTaskkillPath } from './windows-system';

export const {
  EngineImportError, IMPORT_LIMITS, NAME_PREFIX, importSources, findSource, makeCodexRunDeps,
  boundSessionIndex, boundThreadIndex, listExternal, readExternal, copyGrokSession, grokLoadCheck,
  removeGrokCopy, scanCodexPages, claudeProjectName,
  qwenGlobalDir, qwenRuntimeDir, qwenProjectName, validThread, folderKey, isoOf, mapLimit, record, str,
  createScanner, scanRows, createScanBoard, createSuggested, readScanGuides, inspectFolder, warmReader,
} = createHost({
  load: () => require(join(__dirname, '../documents/engine-import.cjs')),
  planLimits: LAST_PLAN_LIMITS, homedir, accountHome, childEnvironment, findCodex,
  codexAccountFolder, hostCodexHome, prepareCodexAccount, spawnEngine, systemTaskkillPath,
});
