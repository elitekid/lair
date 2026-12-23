// Trash requests: read it, take conversations back, delete them for good and choose how long they stay.
import type { TrashRequest } from '../../shared/requests/trash';
import type { SessionTrash } from '../session-trash';
import type { AppRequestHandlers } from './types';

export type TrashKind = TrashRequest['kind'];

export function trashHandlers(trash: Pick<SessionTrash, 'view' | 'restore' | 'purge' | 'setKeepDays'>): AppRequestHandlers<TrashKind> {
  return {
    'undo-delete-session': request => trash.restore(request.sessionId),
    'read-trash': () => trash.view(),
    'purge-trash': request => trash.purge(request.sessionIds),
    'set-trash-keep': request => trash.setKeepDays(request.days),
  };
}
