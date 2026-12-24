// Recognize Korean backend messages here. These are protocol inputs, separate from UI copy.
// Each function documents removal conditions. Drop fallbacks for older desktop responses without keys once the minimum remote version supports keys.
// Keep readers for stored history and checks for current producers that still send only text. Exclude this file from src/shared/i18n/migrated.ts.
import { uiLanguage } from '../shared/i18n/core.js';
import { wire, wireLocal, type WireText, type WireTexts } from '../shared/i18n/wire.js';
import { t as workText } from '../shared/i18n/work-misc.js';
import { t as spText } from '../shared/i18n/settings-panels.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { updateWhyText, type WhyText } from '../logic/update-why.js';

/** Recognize installation rejections from src/backend/engine-children.ts. Remove this older desktop fallback when the minimum remote version sends engine-installing like current versions. */
export function isInstallingRejection(message: string): boolean {
  return / 설치 중이야\. 끝난 뒤 다시 해 줘\.$/.test(message);
}

/** Recognize cancellation before sending by literal key, localized text or Korean or English sentence. Drop this older desktop fallback once the minimum remote version sends the code. */
export function isLegacySendCancelled(raw: string): boolean {
  if (raw.includes('wireWork.stop.sendCancelled')) return true;
  const own = shellText('shell.send.cancelledBeforeSend').replace(/\.$/, '');
  return raw.includes(own) || /보내기 전에 취소했/.test(raw) || /cancel+ed before sending/i.test(raw);
}

/** Recognize PR creation rejected because the branch or commit changed. Drop this older desktop fallback once the minimum remote version sends the code. */
export function isLegacyPrHeadChanged(message: string): boolean {
  return message.includes('브랜치나 커밋이 바뀌었어');
}

/** Recognize rejection when engine terminals are full. Drop this older desktop fallback once the minimum remote version sends the code. */
export function isLegacyEngineFull(message: string): boolean {
  return message.includes('엔진 터미널은 4개까지 함께 켜 둘 수 있어');
}

/** Supply the missing certificate key for legacy remote address checks, using the parenthesized code as argument. Drop this older desktop fallback once the minimum remote version sends the code. */
export function legacyReachCert<T extends { detail: string; detailI18n?: WireText }>(item: T): T {
  if (item.detailI18n) return item;
  const found = /^인증서를 확인하지 못했어\(([^)]*)\)/.exec(item.detail);
  return found ? { ...item, detailI18n: wire('wireDoor.reach.certFailed', { code: found[1] }) } : item;
}

/** Recognize activity titles for starts in new worktrees or isolated copies (worktreeNotice and copyNotice in src/backend/worktrees.ts). Keep support for older desktops and stored history lacking titleI18n even after raising the minimum remote version. */
export function isWorktreeStartNotice(title: string): boolean {
  return title.includes('새 작업트리에서 시작했어') || title.includes('격리 복사본에서 시작했어');
}

/** Recognize conversation locks by the missing app workspace prefix from src/backend/service.ts. Summaries recompute the reason without persisting it. Drop this older desktop fallback once the minimum remote version supplies lockedReasonI18n like current versions. */
export function isNoWorkspaceReason(reason: string): boolean {
  return reason.startsWith('먼저 앱에서 사용할 작업 폴더를 선택하고 확인해 줘.');
}

/** Translate backend conversation reference progress only for English UI. Current activities carry titleI18n but stored request history may lack it. Keep this fallback across minimum remote version increases. */
export function chatRefNoteText(message: string): string {
  if (uiLanguage() !== 'en') return message;
  let found = /^참조한 대화 (\d+)개를 실었습니다$/.exec(message);
  if (found) return `Included ${found[1]} referenced chats`;
  found = /^참조한 대화를 찾지 못했습니다: (.*)$/s.exec(message);
  if (found) return `Couldn't find the referenced chat: ${found[1]}`;
  found = /^참조는 한 요청에 3개까지 싣습니다: (.*)$/s.exec(message);
  if (found) return `Up to 3 references are included per request: ${found[1]}`;
  found = /^(?:문맥|Context) 여유가 없어 참조한 대화를 싣지 못했습니다: (.*)$/s.exec(message);
  if (found) return `Not enough context room to include the referenced chat: ${found[1]}`;
  if (message === '참조한 대화 일부만 실었습니다') return 'Included only part of the referenced chats';
  if (message === '이 대화 자신은 참조로 싣지 않았습니다') return "This chat isn't included as a reference to itself";
  return message;
}

/**
 * Translate queue hold reasons from afterRun in service.ts only for English UI.
 * Current items include heldReasonI18n. Keep this table across minimum remote version increases because conversation history stores queued items with older unkeyed reasons.
 */
const HELD_REASON_EN: Record<string, string> = {
  '자동으로 이어 가기를 기다리고 있어.': 'Waiting to continue automatically.',
  '앞 요청이 실패해 멈춰 뒀어.': 'Paused because the previous request failed.',
  '앞 요청의 결과를 확인하지 못해 멈춰 뒀어.': 'Paused because the result of the previous request could not be confirmed.',
  '중지해서 멈춰 뒀어.': 'Paused because the request was stopped.',
};
export function heldReasonText(message: string): string {
  // Apply the updated UI wording only to long-running delegation details. Both messages are computed when building the attention list
  // and never stored. The wording changed before detailI18n was added. Only older desktops send text matching these two patterns.
  // Remove this fallback when the minimum remote version includes the wording change.
  const command = /^명령 · (\d+)분 넘게 진행 중이야$/.exec(message);
  if (command) return wireLocal(wire('wireWork.longRunning.command', { minutes: command[1] }), message);
  const delegation = /^(.*) · (생성|쓰기|조사) · 7분 넘게 진행 중이야$/.exec(message);
  if (delegation) {
    const mode = ({ 생성: 'Generate', 쓰기: 'Write', 조사: 'Research' } as Record<string, string>)[delegation[2]] ?? delegation[2];
    return workText('workMisc.state.delegationLong', { head: delegation[1], mode: uiLanguage() === 'en' ? mode : delegation[2] });
  }
  if (uiLanguage() !== 'en') return message;
  return HELD_REASON_EN[message] ?? message;
}

/** Translate resume rejections from service.ts, preserving unknown text. Current desktops key the table and pattern matches except the removed engine login rejection. Drop both table and patterns once the minimum remote version supports these keys. */
const RECOVERY_REJECT_EN: Record<string, string> = {
  '멈췄을 때 설정을 확인해 줘.': 'Check the settings for when a request stops.',
  '넘길 순서의 줄을 확인해 줘.': 'Check the lines in the hand-off order.',
  '취소할 이어 가기 예약이 없어.': 'There is no scheduled continue to cancel.',
  '지금 이어 갈 예약이 없어.': 'There is no scheduled continue to run now.',
  '지금은 이 대화가 다른 일을 하고 있어. 끝난 뒤 다시 눌러 줘.': 'This chat is busy with something else right now. Try again when it finishes.',
  '다른 계정으로 이어 갈 수 있는 사용 한도 요청이 아니야.': "This isn't a usage-limit request that can continue with another account.",
  '지금 쓰던 계정이야. 다른 계정을 골라 줘.': "That's the account already in use. Pick a different account.",
  '고른 계정이 지금 사용 한도에 걸려 있어 이어 가지 않았어. 한도가 풀린 뒤 다시 눌러 줘.': 'The chosen account is at its usage limit right now, so nothing was continued. Try again after the limit resets.',
  '이 요청이 실은 위임 결과 글을 읽지 못해 다른 계정으로 넘기지 않았어.': 'The delegation result text this request carried could not be read, so it was not handed off to another account.',
  '다시 실을 위임 결과가 너무 커서 다른 계정으로 넘기지 않았어.': 'The delegation results to carry again are too large, so the request was not handed off to another account.',
  '이어 갈 엔진 대화를 찾지 못해 멈췄어.': "Stopped because the engine chat to continue couldn't be found.",
  '폴더를 다른 작업이 쓰고 있어 이어 가기를 미뤘어.': 'Another task is using the folder, so continuing was postponed.',
  '엔진을 갱신하고 있어 이어 가기를 미뤘어.': 'The engine is updating, so continuing was postponed.',
  '이어 가기 예약이 바뀌어 시작하지 않았어.': "The scheduled continue changed, so it didn't start.",
  '계정을 지우는 중이야. 끝난 뒤 다시 골라 줘.': 'The account is being removed. Pick it again when that finishes.',
};
export function recoveryRejectText(message: string): string {
  if (uiLanguage() !== 'en') return message;
  const known = RECOVERY_REJECT_EN[message];
  if (known) return known;
  const found = /^이어 갈 (.*) 계정을 찾지 못했어\.$/s.exec(message);
  if (found) return `Could not find the ${found[1]} account to continue with.`;
  return message;
}

/**
 * Translate backend file card labels and preview errors, preserving unknown text.
 * All current producers supply keys, including sensitive location rejections during external editor path checks.
 * Drop this older desktop fallback when the minimum remote version supports all these keys.
 */
const FILE_NOTE_EN: Record<string, string> = {
  '민감한 위치라 열지 않았어.': 'Not opened because it is in a sensitive location.',
  '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.': 'Viewing files outside the work folder from remote devices is turned off.',
  '작업 폴더 밖': 'Outside work folder',
  '민감한 위치': 'Sensitive location',
  '20 MiB를 넘는 이미지는 열 수 없어.': 'Images over 20 MiB cannot be opened.',
};
const FILE_NOTE_KO: Record<string, string> = {
  '민감한 위치라 열지 않았어.': '민감한 위치라 열지 않았습니다.',
  '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.': '원격에서 작업 폴더 밖 파일 보기가 꺼져 있습니다.',
  '20 MiB를 넘는 이미지는 열 수 없어.': '20 MiB를 넘는 이미지는 열 수 없습니다.',
};
export function fileNoteText(message: string): string {
  if (uiLanguage() !== 'en') return FILE_NOTE_KO[message] ?? message;
  return FILE_NOTE_EN[message] ?? message;
}

/**
 * Localize an array using a parallel key array of equal length. Keep the originals if the array is missing or lengths differ.
 * Keep the original for null entries and use wireLocal(key, original) otherwise. Call once at render time.
 */
export function wireTextList(raw: readonly string[], paired?: WireTexts): string[] {
  if (!paired || paired.length !== raw.length) return [...raw];
  return raw.map((text, index) => {
    const key = paired[index];
    return key ? wireLocal(key, text) : text;
  });
}

/** Recognize engine retry titles from src/backend/claude-cli.ts and codex-activity.ts. Keep support for older desktops and stored history lacking titleI18n even after raising the minimum remote version. */
export function isRetryNoticeTitle(title: string): boolean {
  return /^(Codex|Claude)가 다시 시도/.test(title);
}

/** Recognize Claude thinking row titles in older records lacking titleI18n (src/backend/claude-activity.ts). Keep for stored request activities across minimum remote version increases. */
export function isThinkingTitle(title: string): boolean {
  return title === '생각 정리';
}

/** Map fixed progress text stored on completed requests (turn.progress in src/backend/service.ts) to UI dictionary keys. Return undefined for unknown text. Current versions send progressI18n but stored history can lack it, so keep across minimum remote version increases. */
export function endedProgressKey(progress: string): 'workGit.act.live.ended' | 'workGit.act.live.unknown' | 'workGit.act.live.interrupted' | 'workGit.act.live.failed' | undefined {
  return progress === '끝남' ? 'workGit.act.live.ended' : progress === '실행 결과 확인 필요' ? 'workGit.act.live.unknown'
    : progress === '중단됨' ? 'workGit.act.live.interrupted' : progress === '실행 실패' ? 'workGit.act.live.failed' : undefined;
}

/** Localize the update helper result using its why code (src/desktop/update/helper-*.ts). Show reason unchanged if the code is missing or unrecognized in an older result file. */
export function updateReasonText(reason: string, why?: unknown): string {
  return updateWhyText(why, spText as unknown as WhyText) ?? reason;
}
