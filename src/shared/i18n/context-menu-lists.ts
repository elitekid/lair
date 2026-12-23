// Pane header, notification and schedule menus under contextMenu.lists for src/renderer/context-menu-lists.ts.
// Use formal Korean noun phrases. Reuse keys for rename, open and delete.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Pane header
  'contextMenu.lists.pane.solo': '한 칸 보기',
  'contextMenu.lists.pane.git': 'Git 보기',
  'contextMenu.lists.pane.closeOthers': '다른 칸 모두 닫기',
  'contextMenu.lists.pane.move': '옮기기',
  'contextMenu.lists.pane.moveUp': '위로 옮기기',
  'contextMenu.lists.pane.moveDown': '아래로 옮기기',
  'contextMenu.lists.pane.moveLeft': '왼쪽으로 옮기기',
  'contextMenu.lists.pane.moveRight': '오른쪽으로 옮기기',
  'contextMenu.lists.pane.moveNone': '그 방향에 옮길 칸이 없습니다.',
  'contextMenu.lists.pane.moveFailed': '칸을 옮기지 못했습니다. 자리가 너무 좁거나 한 칸 보기 중일 수 있습니다.',
  // Schedule rows
  'contextMenu.lists.schedule.running': '지금 실행 중인 예약입니다.',
});

const en = defineEn(ko, {
  'contextMenu.lists.pane.solo': 'Single pane view',
  'contextMenu.lists.pane.git': 'View Git',
  'contextMenu.lists.pane.closeOthers': 'Close other panes',
  'contextMenu.lists.pane.move': 'Move',
  'contextMenu.lists.pane.moveUp': 'Move up',
  'contextMenu.lists.pane.moveDown': 'Move down',
  'contextMenu.lists.pane.moveLeft': 'Move left',
  'contextMenu.lists.pane.moveRight': 'Move right',
  'contextMenu.lists.pane.moveNone': 'There is no pane in that direction.',
  'contextMenu.lists.pane.moveFailed': 'Could not move the pane. There may not be enough room, or single-pane view is on.',
  'contextMenu.lists.schedule.running': 'This schedule is running right now.',
});

export const t = makeText(ko, en);
