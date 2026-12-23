// File tree, library and work material menus under contextMenu.files for src/renderer/context-menu-files.ts.
// Use formal Korean noun phrases. Reuse keys for open, copy, delete, rename, copy path and reasons actions are blocked.
// Include shared file menu labels from src/renderer/file-menu.ts.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'contextMenu.files.attach': '대화에 첨부',
  'contextMenu.files.copyPath': '전체 경로 복사',
  'contextMenu.files.copyRelative': '상대 경로 복사',
  'contextMenu.files.copyName': '이름 복사',
  'contextMenu.files.openDefault': '기본 앱으로 열기',
  'contextMenu.files.openWith': '다른 앱으로 열기',
  'contextMenu.files.openWithMore': '다른 앱으로 열기…',
  'contextMenu.files.chooseApp': '앱 고르기…',
  'contextMenu.files.gotoMessage': '메시지로 가기',
  'contextMenu.files.trash': '휴지통으로',
});

const en = defineEn(ko, {
  'contextMenu.files.attach': 'Attach to chat',
  'contextMenu.files.copyPath': 'Copy full path',
  'contextMenu.files.copyRelative': 'Copy relative path',
  'contextMenu.files.copyName': 'Copy name',
  'contextMenu.files.openDefault': 'Open with default app',
  'contextMenu.files.openWith': 'Open with',
  'contextMenu.files.openWithMore': 'Open with…',
  'contextMenu.files.chooseApp': 'Choose app…',
  'contextMenu.files.gotoMessage': 'Go to message',
  'contextMenu.files.trash': 'Move to Trash',
});

export const t = makeText(ko, en);
