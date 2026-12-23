import { t } from '../../shared/i18n/desktop-browser';
import type { PreviewProfileInput, PreviewProfileSaveResult, PreviewProfileValues } from '../../shared/preview-tab';
import type { Vault } from './vault';

export interface VaultProfileMethodsDeps {
  vault: Pick<Vault, 'load' | 'findProfile' | 'revealProfile' | 'saveProfile' | 'removeProfiles'>;
  partitionOf: (projectKey: string) => string;
  vaultGuard: () => void;
  refreshLogins: (partition: string) => void;
}

export interface VaultProfileMethods {
  profileGet(projectKey: string, id: string): Promise<PreviewProfileValues | null>;
  profileSave(projectKey: string, input: PreviewProfileInput): Promise<PreviewProfileSaveResult>;
  profileRemove(projectKey: string, ids: string[]): Promise<void>;
}

export function createVaultProfileMethods(deps: VaultProfileMethodsDeps): VaultProfileMethods {
  const { vault, partitionOf, vaultGuard, refreshLogins } = deps;
  return {
    async profileGet(projectKey, id) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      await vault.load(partition);
      const profile = vault.findProfile(partition, id);
      if (!profile) return null;
      const revealed = await vault.revealProfile(partition, id, profile.rev);
      return revealed.ok ? revealed.values : null;
    },
    async profileSave(projectKey, input) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      const saved = await vault.saveProfile(partition, input);
      refreshLogins(partition);
      return saved;
    },
    async profileRemove(projectKey, ids) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      const removed = await vault.removeProfiles(partition, ids);
      refreshLogins(partition);
      if (removed < new Set(ids).size) throw new Error(t('desktopBrowser.vault.removeFailed'));
    },
  };
}
