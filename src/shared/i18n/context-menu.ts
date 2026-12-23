// Context menu strings under contextMenu for src/renderer/context-menu-surfaces.ts.
// Use formal Korean noun phrases. Reuse keys for rename, copy, open and delete.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Selected text actions
  'contextMenu.selection.copy': '선택한 글 복사',
  'contextMenu.selection.toChat': '선택한 글을 대화에 넣기',
  'contextMenu.selection.tooLong': '선택한 글이 너무 깁니다(8,000자까지)',
  // User message bubble
  'contextMenu.user.copy': '요청 복사',
  'contextMenu.user.toComposer': '입력창으로 가져오기',
  'contextMenu.settingsTopic.start': '이 주제 진행',
  // Suggested next message row
  'contextMenu.suggest.send': '보내기',
  'contextMenu.suggest.edit': '고쳐서 보내기',
  'contextMenu.user.stop': '요청 중지',
  'contextMenu.user.cancel': '보낸 글 취소',
  // Reply and submenus
  'contextMenu.answer.submenu': '이 답변',
  // Ask AI inserts a draft in the composer without sending it.
  'contextMenu.ask.submenu': 'AI에게 요청',
  'contextMenu.ask.explainCode': '이 코드 설명 요청',
  'contextMenu.ask.fixCode': '이 코드 고치기 요청',
  'contextMenu.ask.explainError': '이 오류 설명 요청',
  'contextMenu.draft.explainCode': (p: { code: string }) => `다음 코드를 설명해 주세요.\n\n${p.code}\n`,
  'contextMenu.draft.fixCode': (p: { code: string }) => `다음 코드의 문제를 찾아 고쳐 주세요.\n\n${p.code}\n`,
  'contextMenu.draft.explainError': (p: { body: string }) => `다음 도구 실행 오류의 원인과 해결 방법을 설명해 주세요.\n\n${p.body}\n`,
  // Images
  'contextMenu.image.open': '크게 보기',
  // Attachment chips and result files
  'contextMenu.chip.copyPath': '경로 복사',
  // Activity log row
  'contextMenu.tool.copyInput': '입력 복사',
  'contextMenu.tool.copyBody': '내용 복사',
  // Links
  'contextMenu.link.openLair': 'Lair 브라우저에서 열기',
  'contextMenu.link.openExternal': '기본 브라우저에서 열기',
  'contextMenu.link.copy': '링크 주소 복사',
  'contextMenu.link.blocked': '이 주소는 Lair를 실행하는 컴퓨터 쪽 주소라 이 화면에서는 열 수 없습니다.',
  'contextMenu.link.noPane': '브라우저 칸을 쓸 수 없어 이 주소를 열 수 없습니다.',
  // Delegation card
  'contextMenu.deleg.copyId': '위임 번호 복사',
  // Sidebar conversation row
  'contextMenu.session.copyPath': '작업 폴더 경로 복사',
  'contextMenu.session.openInEmptyPane': '빈 칸에 열기',
  // Reasons actions are blocked
  'contextMenu.blocked.busy': '지금은 이 동작을 실행할 수 없습니다.',
  'contextMenu.editor.loading': '불러오고 있습니다',
  'contextMenu.blocked.codeLong': (p: { max: number }) => `코드가 ${p.max}줄을 넘어 요청 초안에 넣을 수 없습니다.`,
  'contextMenu.blocked.tooLong': '내용이 너무 길어 요청 초안에 넣을 수 없습니다.',
  // Shared helpers (context-menu-actions.ts)
  'contextMenu.act.onHost': (p: { label: string }) => `${p.label} · 연결한 컴퓨터`,
  'contextMenu.act.editor': '외부 편집기로 열기…',
  'contextMenu.act.terminal': '터미널에서 열기',
});

const en = defineEn(ko, {
  'contextMenu.selection.copy': 'Copy selection',
  'contextMenu.selection.toChat': 'Add selection to chat',
  'contextMenu.selection.tooLong': 'The selection is too long (8,000 characters max)',
  'contextMenu.user.copy': 'Copy request',
  'contextMenu.user.toComposer': 'Bring into input',
  'contextMenu.settingsTopic.start': 'Continue with this topic',
  'contextMenu.suggest.send': 'Send',
  'contextMenu.suggest.edit': 'Edit and send',
  'contextMenu.user.stop': 'Stop request',
  'contextMenu.user.cancel': 'Cancel sent message',
  'contextMenu.answer.submenu': 'This reply',
  'contextMenu.ask.submenu': 'Ask AI',
  'contextMenu.ask.explainCode': 'Ask to explain this code',
  'contextMenu.ask.fixCode': 'Ask to fix this code',
  'contextMenu.ask.explainError': 'Ask to explain this error',
  'contextMenu.draft.explainCode': (p: { code: string }) => `Please explain the following code.\n\n${p.code}\n`,
  'contextMenu.draft.fixCode': (p: { code: string }) => `Please find and fix the problem in the following code.\n\n${p.code}\n`,
  'contextMenu.draft.explainError': (p: { body: string }) => `Please explain the cause of the following tool error and how to fix it.\n\n${p.body}\n`,
  'contextMenu.image.open': 'View larger',
  'contextMenu.chip.copyPath': 'Copy path',
  'contextMenu.tool.copyInput': 'Copy input',
  'contextMenu.tool.copyBody': 'Copy details',
  'contextMenu.link.openLair': 'Open in Lair browser',
  'contextMenu.link.openExternal': 'Open in default browser',
  'contextMenu.link.copy': 'Copy link address',
  'contextMenu.link.blocked': "This address is on the computer running Lair, so it can't be opened from this screen.",
  'contextMenu.link.noPane': "The browser pane isn't available, so this address can't be opened.",
  'contextMenu.deleg.copyId': 'Copy delegation ID',
  'contextMenu.session.copyPath': 'Copy work folder path',
  'contextMenu.session.openInEmptyPane': 'Open in an empty pane',
  'contextMenu.blocked.busy': "This action can't run right now.",
  'contextMenu.editor.loading': 'Loading…',
  'contextMenu.blocked.codeLong': (p: { max: number }) => `The code is over ${p.max} lines, so it can't be put into a request draft.`,
  'contextMenu.blocked.tooLong': "The content is too long to put into a request draft.",
  'contextMenu.act.onHost': (p: { label: string }) => `${p.label} · connected computer`,
  'contextMenu.act.editor': 'Open in external editor…',
  'contextMenu.act.terminal': 'Open in terminal',
});

export const t = makeText(ko, en);
