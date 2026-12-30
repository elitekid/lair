// Publish a finished file under a name that must not exist yet. Node only.
import { constants } from 'node:fs';
import { copyFile, link } from 'node:fs/promises';

/**
 * Give source the name destination without ever replacing a file; an existing one fails with EEXIST.
 * Volumes without hard links (SMB, FAT) take an exclusive copy instead and return true. source stays either way.
 */
export async function linkNew(source: string, destination: string): Promise<boolean> {
  try { await link(source, destination); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
  }
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  return true;
}
