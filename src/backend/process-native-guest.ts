// Synchronous guest registration reads and the storage copy marker (native/processes/desktop_guest.pruv).
import type { LifeFault } from './process-native-life';

export interface GuestNative {
  /** json holds the readable registrations and is empty when the file is missing or unusable. */
  guestReadConfig(path: string): { unreadable: boolean; json: string };
  /** JSON array of the hosts whose screen storage was copied. */
  guestCopiedHosts(path: string): string;
  guestMarkCopied(path: string, temp: string, hostId: string): LifeFault;
}

export const GUEST_NATIVE: (keyof GuestNative)[] = ['guestReadConfig', 'guestCopiedHosts', 'guestMarkCopied'];
