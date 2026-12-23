// Right panel tab, preview body, browser tab and status bar menus under contextMenu.panels for src/renderer/context-menu-panels.ts.
// Use formal Korean noun phrases. Reuse keys for close, copy, copy path and refresh.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // File panel tab and preview body
  'contextMenu.panels.tab.closeOthers': '다른 탭 닫기',
  'contextMenu.panels.tab.closeRight': '오른쪽 탭 모두 닫기',
  'contextMenu.panels.tab.pin': '탭 고정',
  'contextMenu.panels.file.attach': '대화에 첨부',
  // Browser panel tab
  'contextMenu.panels.browser.copyAddress': '주소 복사',
  // Engine row in settings
  'contextMenu.panels.engine.recheck': '다시 확인',
  'contextMenu.panels.engine.update': '업데이트',
  'contextMenu.panels.engine.detail': '엔진 상세',
  'contextMenu.panels.engine.copyCommand': '명령 복사',
  'contextMenu.panels.engine.turnOn': '켜기',
  'contextMenu.panels.engine.turnOff': '끄기',
});

const en = defineEn(ko, {
  'contextMenu.panels.tab.closeOthers': 'Close other tabs',
  'contextMenu.panels.tab.closeRight': 'Close tabs to the right',
  'contextMenu.panels.tab.pin': 'Keep tab open',
  'contextMenu.panels.file.attach': 'Attach to chat',
  'contextMenu.panels.browser.copyAddress': 'Copy address',
  'contextMenu.panels.engine.recheck': 'Check again',
  'contextMenu.panels.engine.update': 'Update',
  'contextMenu.panels.engine.detail': 'Engine details',
  'contextMenu.panels.engine.copyCommand': 'Copy command',
  'contextMenu.panels.engine.turnOn': 'Turn on',
  'contextMenu.panels.engine.turnOff': 'Turn off',
});

export const t = makeText(ko, en);
