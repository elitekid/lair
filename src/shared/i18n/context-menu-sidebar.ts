// Sidebar folder header, empty space, project and worktree menus under contextMenu.sidebar for src/renderer/context-menu-sidebar.ts.
// Use formal Korean noun phrases. Reuse keys for open, copy, rename and new conversation.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Folder header
  'contextMenu.sidebar.collapse': '접기',
  'contextMenu.sidebar.expand': '펼치기',
  // Empty space
  'contextMenu.sidebar.findChat': '대화 찾기',
  // Project and worktree rows
  'contextMenu.sidebar.git': 'Git 보기',
  'contextMenu.sidebar.copyName': '이름 복사',
  'contextMenu.sidebar.copyBranch': '브랜치 이름 복사',
  // Ask AI draft for a worktree row
  'contextMenu.sidebar.ask.merge': '합치기 요청',
  'contextMenu.sidebar.ask.pr': 'PR 만들기 요청',
  'contextMenu.sidebar.ask.baseFallback': '기본 브랜치',
  'contextMenu.sidebar.draft.merge': '작업트리 브랜치 `{branch}` 를 `{base}` 에 합쳐 주세요. 진행 전에 충돌 가능성을 알려 주세요.',
  'contextMenu.sidebar.draft.pr': '작업트리 브랜치 `{branch}` 로 PR 을 만들어 주세요. 제목과 설명은 변경 내용으로 정해 주세요.',
});

const en = defineEn(ko, {
  'contextMenu.sidebar.collapse': 'Collapse',
  'contextMenu.sidebar.expand': 'Expand',
  'contextMenu.sidebar.findChat': 'Find chats',
  'contextMenu.sidebar.git': 'View Git',
  'contextMenu.sidebar.copyName': 'Copy name',
  'contextMenu.sidebar.copyBranch': 'Copy branch name',
  'contextMenu.sidebar.ask.merge': 'Ask to merge',
  'contextMenu.sidebar.ask.pr': 'Ask to create a PR',
  'contextMenu.sidebar.ask.baseFallback': 'the default branch',
  'contextMenu.sidebar.draft.merge': 'Please merge the worktree branch `{branch}` into `{base}`. Tell me about possible conflicts before you proceed.',
  'contextMenu.sidebar.draft.pr': 'Please create a PR from the worktree branch `{branch}`. Decide the title and description from the changes.',
});

export const t = makeText(ko, en);
