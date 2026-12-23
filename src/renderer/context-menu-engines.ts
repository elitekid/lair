// Provide context menu items for engine rows in Settings > Engines and accounts. Identify engines by data-engine-row.
// Keep build synchronous and cheap. Call only engineMenuState (memory only), with no IPC, disk access or list scans. Recheck on execution.
import type { EngineId } from '../shared/contracts.js';
import { ENGINE_IDS } from '../shared/contracts.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as panelsText } from '../shared/i18n/context-menu-panels.js';
import { t as hubText } from '../shared/i18n/engines.js';
import { engineAutoState, engineMenuState, engineSwitchState, setEngineAutoUpdate, isMain, openEngineEntry, recheckEngine, setEngineEnabled, updateEngine } from './acp-engines-view.js';
import { copyText } from './context-menu-actions.js';
import type { MenuGroup, MenuItem } from './context-menu.js';

function rowEngine(row: Element): EngineId | null {
  const id = (row as HTMLElement).dataset.engineRow;
  return ENGINE_IDS.find(engine => engine === id) ?? null;
}

export function engineRowMenuGroups(row: Element): MenuGroup[] | null {
  const id = rowEngine(row);
  if (!id) return null;
  const state = engineMenuState(id);
  const first: MenuItem[] = [{
    label: panelsText('contextMenu.panels.engine.recheck'),
    disabled: state.canRecheck ? undefined : contextText('contextMenu.blocked.busy'),
    run: () => { if (engineMenuState(id).canRecheck) recheckEngine(id); },
  }];
  if (state.canUpdate && engineSwitchState(id).on) first.push({
    label: panelsText('contextMenu.panels.engine.update'),
    run: () => { if (engineMenuState(id).canUpdate) updateEngine(id); },
  });
  const auto = engineAutoState(id);
  if (auto.show) first.push({
    label: hubText('engines.auto.label'),
    checked: auto.included,
    run: () => { const now = engineAutoState(id); if (now.show) setEngineAutoUpdate(id, !now.included); },
  });
  const power = engineSwitchState(id);
  first.push({
    label: panelsText(power.on ? 'contextMenu.panels.engine.turnOff' : 'contextMenu.panels.engine.turnOn'),
    disabled: power.canToggle ? undefined : contextText('contextMenu.blocked.busy'),
    run: () => { const now = engineSwitchState(id); if (now.canToggle) void setEngineEnabled(id, !now.on); },
  });
  // Omit details for disabled secondary engines with nothing to expand. The four primary engines still offer account management when disabled.
  const second: MenuItem[] = power.on || isMain(id)
    ? [{ label: panelsText('contextMenu.panels.engine.detail'), run: () => openEngineEntry(id) }] : [];
  if (state.copyCommand) second.push({
    label: panelsText('contextMenu.panels.engine.copyCommand'),
    run: () => { const command = engineMenuState(id).copyCommand; if (command) copyText(command); },
  });
  return second.length ? [first, second] : [first];
}
