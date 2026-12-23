// Terminal pane menu under contextMenu.terminal for src/renderer/context-menu-terminal.ts.
// Use formal Korean noun phrases. Reuse keys for copy, split, close pane, find and send selection to conversation.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  'contextMenu.terminal.paste': '붙여넣기',
  'contextMenu.terminal.selectAll': '모두 선택',
  'contextMenu.terminal.clear': '화면 지우기',
  'contextMenu.terminal.notRunning': '터미널이 실행 중이 아닙니다.',
  'contextMenu.terminal.pasteFailed': '클립보드를 읽지 못했습니다. 키보드 붙여넣기(⌘V·Ctrl+Shift+V)를 쓰세요. {reason}',
  'contextMenu.terminal.pasteEmpty': '클립보드에 붙여넣을 글이 없습니다.',
});

const en = defineEn(ko, {
  'contextMenu.terminal.paste': 'Paste',
  'contextMenu.terminal.selectAll': 'Select all',
  'contextMenu.terminal.clear': 'Clear screen',
  'contextMenu.terminal.notRunning': 'The terminal is not running.',
  'contextMenu.terminal.pasteFailed': "Couldn't read the clipboard. Use keyboard paste (⌘V or Ctrl+Shift+V). {reason}",
  'contextMenu.terminal.pasteEmpty': 'The clipboard has no text to paste.',
});

export const t = makeText(ko, en);
