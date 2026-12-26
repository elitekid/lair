// Wait for the active backup during service shutdown.
import { CLOSE_BACKUP_WAIT_MS } from '../shared/close-budget';
import type { BackupJob } from './backup';

/** The service supplies the active backup or null. */
export interface BackupSettleDeps {
  backupRun: { done: Promise<void>; job: BackupJob } | null;
}

/**
 * Wait up to 10 seconds for completion, then request cancellation and wait until 15 seconds total for the result and cleanup.
 * Retire unresolved jobs at 15 seconds. Report details when cancellation, completion or cleanup cannot be confirmed.
 */
export async function settleBackup(deps: BackupSettleDeps): Promise<{ folder: string; detail: string } | undefined> {
  const entry = deps.backupRun;
  if (!entry) return undefined;
  const { job } = entry;
  const started = performance.now();
  const waitDone = async (until: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        entry.done.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, until - (performance.now() - started))); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  let settled = await waitDone(10_000);
  if (!settled) {
    job.requestAbort();
    settled = await waitDone(CLOSE_BACKUP_WAIT_MS);
  }
  if (!settled) {
    job.retire();
    const detail = job.cleanup === 'deleting' ? '미완성 백업 폴더 삭제가 끝났는지 확인하지 못했습니다.'
      : job.published ? '15초 안에 백업의 완료를 확인하지 못했습니다. 백업 파일 목록은 저장됐지만 마지막 동기화를 확인하지 못했습니다.'
      : '15초 안에 백업의 중단·완료를 확인하지 못했습니다. 백업 폴더는 미완성일 수 있어 지우지 않았습니다.';
    return { folder: job.folder, detail };
  }
  if (job.state === 'aborted' && job.cleanup === 'kept') return { folder: job.folder, detail: job.detail };
  // Include the cause in structured results for backup failures and uncertain outcomes after a post-publication sync error.
  if (job.state === 'failed' || job.state === 'unknown') return { folder: job.folder, detail: job.detail || '백업의 완료를 확인하지 못했습니다.' };
  return undefined;
}
