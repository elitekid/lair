import type { IpcRegister } from '../ipc-register';
import type { createSettingsCompareCoordinator } from './settings-compare';
import type { SettingsApplyStart, SettingsCompareStart } from '../../shared/requests/settings-compare';

export function registerSettingsCompareIpc(deps: {
  handle: IpcRegister['handle'];
  settings: ReturnType<typeof createSettingsCompareCoordinator>;
}): () => void {
  const stops = [
    deps.handle('lair:settings-compare-peers', () => deps.settings.peers()),
    deps.handle('lair:settings-compare', (_event, input: SettingsCompareStart) => deps.settings.compare(input?.computer)),
    deps.handle('lair:settings-apply', (_event, input: SettingsApplyStart) => deps.settings.apply(input?.computer, input?.choices)),
  ];
  return () => {
    for (const stop of stops) stop();
    deps.settings.dispose();
  };
}
