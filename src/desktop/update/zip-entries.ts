import { requireAssets, type ArchiveIndex } from '../../host/assets-native';
import { t } from '../../shared/i18n/desktop-system';

const unreadable = (): Error => new Error(t('desktopSystem.update.zipUnreadable'));

export function nameProblem(code: number, name: string): string | null {
  switch (code) {
    case 21: return t('desktopSystem.update.entryOddChar');
    case 22: return t('desktopSystem.update.entryAbsolute', { name });
    case 23: return t('desktopSystem.update.entryParent', { name });
    case 24: return t('desktopSystem.update.entryOddPart', { name });
    default: return null;
  }
}

function zipProblem(code: number, name: string): Error {
  switch (code) {
    case 2: return new Error(t('desktopSystem.update.zipUnsupported'));
    case 3: return new Error(t('desktopSystem.update.entryEncrypted', { name }));
    case 4: return new Error(t('desktopSystem.update.entryExtraField', { name }));
    case 5: return new Error(t('desktopSystem.update.entryKindBad', { name }));
    case 6: return new Error(t('desktopSystem.update.entryHeaderDiffers', { name }));
    case 7: return new Error(t('desktopSystem.update.linkTargetBad', { name }));
    case 8: return new Error(t('desktopSystem.update.entryDuplicate', { name }));
    case 9: return new Error(t('desktopSystem.update.entryUnderLink', { name }));
    case 10: return new Error(t('desktopSystem.update.packageEmpty'));
    case 11: return new Error(t('desktopSystem.update.zipListDiffers'));
    default: {
      const problem = nameProblem(code, name);
      return problem ? new Error(t('desktopSystem.update.packageUnsafe', { problem })) : unreadable();
    }
  }
}

export async function zipIndex(zipPath: string, signal?: AbortSignal, listing?: string, links?: { mac: boolean; swaps: number }): Promise<ArchiveIndex> {
  signal?.throwIfAborted();
  const assets = requireAssets();
  const reader = new assets.ZipReader();
  const cancel = (): void => reader.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  let result: ArchiveIndex | null;
  try {
    result = await reader.read(zipPath, 1024, 0x5855, listing, links?.mac, links?.swaps);
  } catch {
    signal?.throwIfAborted();
    throw unreadable();
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  signal?.throwIfAborted();
  if (!result) throw unreadable();
  if (result.errorCode !== 0) throw zipProblem(result.errorCode, result.errorName);
  return result;
}
