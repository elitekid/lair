// Resolve the real path key for a write reservation or return a user-facing rejection. Consolidates four cases from src/backend/service.ts and accepts only a path.
import { WireError, wire } from '../shared/i18n/wire';
import { writeTargetKey } from './folder-status';
import { message } from './requests/common';
import { wireReason } from './wire-reason';

/** Resolve the working directory's real path key (writeTargetKey). Throw a WireError with a localization key on failure. */
export function writeKeyOrExplain(path: string): Promise<string> {
  return writeTargetKey(path).catch(error => { throw new WireError(wire('wireRequests.service.writeKeyUnknown', wireReason(error)), `작업 폴더의 실제 경로를 확인하지 못했어. ${message(error)}`); });
}
