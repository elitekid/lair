// vault.ts accepts a replaceable login storage dependency for tests.
// The app supplies ../secure-storage.ts so the main thread never waits for GNOME Keyring.
import { safeStorage } from '../secure-storage';
import { createVault as createVaultWith, type Vault, type VaultDeps } from './vault';

export { isStorableOrigin } from './vault';

export function createVault(deps: Omit<VaultDeps, 'safeStorage'>): Vault {
  return createVaultWith({ ...deps, safeStorage });
}
