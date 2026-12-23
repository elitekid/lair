// Handle gzip transport and file operations only. Pruv batches determine block boundaries and payload ranges.
import type { FileHandle } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { t } from '../../shared/i18n/desktop-system';
import { requireAssets, type TarStep } from '../../host/assets-native';
import { realFs } from './real-fs';
import { nameProblem } from './zip-entries';

const { mkdir, open } = realFs.promises;
const EMPTY = Buffer.alloc(0);
const MAX_BYTES = 8 * 1024 ** 3;
const MAX_ENTRIES = 200_000;
const MAX_LONG_NAME = 4096;

const unreadable = (): Error => new Error(t('desktopSystem.update.tarUnreadable'));

function tarProblem({ name, action }: TarStep): Error {
  const shown = name.slice(0, 300);
  switch (action) {
    case 5: return new Error(t('desktopSystem.update.tarTooLarge', { gib: MAX_BYTES / 1024 ** 3, count: MAX_ENTRIES, bytes: MAX_LONG_NAME }));
    case 6: return new Error(t('desktopSystem.update.entryKindBad', { name: shown }));
    case 7: return new Error(t('desktopSystem.update.tarTopFolder', { name: shown }));
    case 8: return new Error(t('desktopSystem.update.entryDuplicate', { name: shown }));
    case 10: return new Error(t('desktopSystem.update.extractedOutside', { name }));
    case 11: return new Error(t('desktopSystem.update.entryDuplicate', { name }));
    case 12: return new Error(t('desktopSystem.update.tarUnsupported'));
    case 18: return new Error(t('desktopSystem.update.packageEmpty'));
    default: {
      const problem = nameProblem(action, name);
      return problem ? new Error(t('desktopSystem.update.packageUnsafe', { problem })) : unreadable();
    }
  }
}

export async function extractTarGz(options: { archivePath: string; stagingDir: string; signal?: AbortSignal }): Promise<void> {
  const { archivePath, signal } = options;
  const root = resolve(options.stagingDir);
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();

  const api = requireAssets();
  const reader = new api.TarReader(MAX_ENTRIES, MAX_BYTES, MAX_LONG_NAME);
  const cancel = (): void => reader.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  let pending: Buffer = EMPTY;
  let file: FileHandle | undefined;
  let mode = 0;

  const apply = async (data: Buffer, eof: boolean): Promise<void> => {
    signal?.throwIfAborted();
    let steps: TarStep[];
    try {
      steps = await reader.batch(data, eof);
    } catch {
      signal?.throwIfAborted();
      throw unreadable();
    }
    signal?.throwIfAborted();
    for (const step of steps) {
      signal?.throwIfAborted();
      switch (step.action) {
        case 1:
        case 2:
          for (const dir of step.create) await mkdir(resolve(root, dir), { mode: 0o755 });
          if (step.action === 1) {
            mode = step.executable ? 0o755 : 0o644;
            file = await open(resolve(root, step.name), 'wx', mode);
          }
          break;
        case 15:
          pending = Buffer.from(data.subarray(step.offset, step.size));
          break;
        case 16:
          await file!.writeFile(data.subarray(step.offset, step.size), { signal });
          break;
        case 17:
          await file!.chmod(mode);
          await file!.close();
          file = undefined;
          break;
        default:
          throw tarProblem(step);
      }
    }
  };

  const consume = async (source: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of source) {
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      pending = EMPTY;
      await apply(data, false);
    }
    await apply(pending, true);
  };

  try {
    const input = realFs.createReadStream(archivePath, { highWaterMark: 1024 * 1024 });
    const gunzip = createGunzip({ chunkSize: 512 * 1024 });
    if (signal) await pipeline(input, gunzip, consume, { signal });
    else await pipeline(input, gunzip, consume);
  } finally {
    signal?.removeEventListener('abort', cancel);
    await file?.close().catch(() => undefined);
  }
}
