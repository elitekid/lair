// Git panel branch and remote URL menus under contextMenu.gitPanel for src/renderer/context-menu-git-panel.ts.
// Use formal Korean noun phrases. Reuse keys for copy, copy name, copy URL and check remote.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Branch rows
  'contextMenu.gitPanel.branch.switch': '이 브랜치로 바꾸기…',
  'contextMenu.gitPanel.branch.askMerge': '이 브랜치 합치기 요청',
  'contextMenu.gitPanel.branch.currentFallback': '현재 브랜치',
  'contextMenu.gitPanel.draft.merge': (p: { name: string; current: string }) => `브랜치 \`${p.name}\` 을 현재 브랜치(\`${p.current}\`)에 합쳐 주세요. 진행 전에 충돌 가능성을 알려 주세요.`,
  // Remote card URL
  'contextMenu.gitPanel.remote.openBrowser': '브라우저에서 열기',
});

const en = defineEn(ko, {
  'contextMenu.gitPanel.branch.switch': 'Switch to this branch…',
  'contextMenu.gitPanel.branch.askMerge': 'Ask to merge this branch',
  'contextMenu.gitPanel.branch.currentFallback': 'current branch',
  'contextMenu.gitPanel.draft.merge': (p: { name: string; current: string }) => `Please merge the branch \`${p.name}\` into the current branch (\`${p.current}\`). Tell me about possible conflicts before you go ahead.`,
  'contextMenu.gitPanel.remote.openBrowser': 'Open in browser',
});

export const t = makeText(ko, en);
