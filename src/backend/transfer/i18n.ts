import { WireError } from '../../shared/i18n/wire';

export function copyTitle(title: string, computer: string, language: string): string {
  return language === 'en' ? `${title} (from ${computer})` : /* i18n-keep: canonical backend-only Korean text paired with the preceding English version */ `${title} (${computer}에서)`;
}
export function transferError(language: string): Error {
  return new WireError({ key: 'transfer.invalid' }, language === 'en' ? 'The transfer package or selection is invalid or unavailable.' : /* i18n-keep: canonical backend-only Korean error paired with the preceding English version */ '복사 꾸러미나 선택한 항목이 올바르지 않거나 사용할 수 없습니다.', 'transfer-invalid');
}
/** Refuse undo without removing a running session or one with new turns since transfer (sessions.ts undoSessions 'transfer-undo-blocked'). */
export function transferUndoBlockedError(language: string): Error {
  return new WireError({ key: 'transfer.undoBlocked' }, language === 'en' ? 'Undo was refused because the conversation is running or has new requests added after the transfer.' : /* i18n-keep: canonical backend-only Korean error paired with the preceding English version */ '대화가 실행 중이거나 복사 뒤 새 요청이 더해져 되돌리지 않았습니다.', 'transfer-undo-blocked');
}
