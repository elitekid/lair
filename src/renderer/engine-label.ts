// Display engine names and identify engines in history. ENGINE_LABELS supplies product names. Localize retirement markers and import sources here.
// Names in backend-generated Korean text live in src/backend/engine-names.ts.
import { ENGINE_IDS, ENGINE_LABELS, LAIR_ORIGIN, type EngineId, type EngineInfo } from '../shared/contracts.js';
import { isRetiredEngine } from '../logic/engines.js';
import { t } from '../shared/i18n/engines.js';

/** Use connection location and product name when the engine login alias is empty. */
export function engineLoginLabel(engine: EngineId, alias: string | undefined, remote: boolean): string {
  return alias || t(remote ? 'engines.acct2.loginNameRemote' : 'engines.acct2.loginName', { label: ENGINE_LABELS[engine] });
}

/** Append a localized end-of-support marker for retired engines found only in history. Unknown values yield undefined as in the contract table. */
export function engineDisplayName(id: string): string {
  return isRetiredEngine(id) ? t('engines.retiredName', { name: ENGINE_LABELS[id as EngineId] }) : ENGINE_LABELS[id as EngineId];
}

/** Display name of an engine or import source (production Lair). Preserve unknown values. */
export function originName(id: string): string {
  return (ENGINE_IDS as readonly string[]).includes(id) || isRetiredEngine(id) ? engineDisplayName(id) : id === LAIR_ORIGIN ? t('engines.origin.lair') : id;
}

/** True only during actual installation or update. A scheduled update (action update, phase waiting) returns false because the engine remains usable. */
export function engineInstallBusy(info: EngineInfo | undefined): boolean {
  const install = info?.install;
  return Boolean(install) && !(install!.action === 'update' && install!.phase === 'waiting');
}

// Mobile shares history engine detection (default Codex) in src/logic/session-mcp-servers.ts. Re-export to preserve existing imports.
export { engineIdOf } from '../logic/session-mcp-servers.js';
