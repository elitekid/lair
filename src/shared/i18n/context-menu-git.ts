// Changed file and commit history menus under contextMenu.git for src/renderer/context-menu-git.ts.
// Use formal Korean noun phrases. Reuse keys for copy, open GitHub, quote and stage.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Changed file rows
  'contextMenu.git.file.diff': '차이 보기',
  'contextMenu.git.file.review': '변경 검토 요청',
  'contextMenu.git.file.discard': '변경 내용 버리기…',
  'contextMenu.git.file.trash': '새 파일 휴지통으로 옮기기…',
  'contextMenu.git.file.working': '이 파일은 지금 처리 중이거나 이미 처리했습니다.',
  'contextMenu.git.draft.review': (p: { path: string }) => `다음 파일의 변경을 검토해 주세요: \`${p.path}\``,
  // Copy submenu
  'contextMenu.git.copy.path': '경로',
  'contextMenu.git.copy.absPath': '절대 경로',
  'contextMenu.git.copy.shortHash': '짧은 해시',
  'contextMenu.git.copy.fullHash': '전체 해시',
  'contextMenu.git.copy.message': '메시지',
  'contextMenu.git.copy.hashSubject': '해시와 제목',
  // Commit history rows
  'contextMenu.git.commit.detail': '상세 보기',
  'contextMenu.git.commit.inHistory': 'Git 기록에서 보기',
  'contextMenu.git.commit.notGithub': '이 폴더는 GitHub 저장소가 아니라 열 수 없습니다.',
  'contextMenu.git.commit.readFailed': (p: { reason: string }) => `커밋을 읽지 못해 인용할 수 없습니다. ${p.reason}`,
  'contextMenu.git.ask.explain': '이 커밋 설명 요청',
  'contextMenu.git.ask.revert': '이 커밋 되돌리기 요청',
  'contextMenu.git.ask.branch': '여기서 브랜치 만들기 요청',
  'contextMenu.git.draft.explain': (p: { ref: string }) => `${p.ref} 커밋을 설명해 주세요.`,
  'contextMenu.git.draft.revert': (p: { ref: string }) => `${p.ref} 커밋을 git revert 로 되돌리는 커밋을 만들어 주세요. 진행 전에 영향 범위를 알려 주세요.`,
  'contextMenu.git.draft.branch': (p: { ref: string }) => `커밋 ${p.ref}에서 새 브랜치를 만들어 주세요. 브랜치 이름은 제안해 주세요.`,
});

const en = defineEn(ko, {
  'contextMenu.git.file.diff': 'View changes',
  'contextMenu.git.file.review': 'Ask for a review of this change',
  'contextMenu.git.file.discard': 'Discard changes…',
  'contextMenu.git.file.trash': 'Move new file to trash…',
  'contextMenu.git.file.working': 'This file is being processed or has already been handled.',
  'contextMenu.git.draft.review': (p: { path: string }) => `Please review the changes to this file: \`${p.path}\``,
  'contextMenu.git.copy.path': 'Path',
  'contextMenu.git.copy.absPath': 'Absolute path',
  'contextMenu.git.copy.shortHash': 'Short hash',
  'contextMenu.git.copy.fullHash': 'Full hash',
  'contextMenu.git.copy.message': 'Message',
  'contextMenu.git.copy.hashSubject': 'Hash and subject',
  'contextMenu.git.commit.detail': 'View details',
  'contextMenu.git.commit.inHistory': 'View in Git history',
  'contextMenu.git.commit.notGithub': "This folder isn't a GitHub repository, so it can't be opened.",
  'contextMenu.git.commit.readFailed': (p: { reason: string }) => `Could not read the commit, so it can't be quoted. ${p.reason}`,
  'contextMenu.git.ask.explain': 'Ask to explain this commit',
  'contextMenu.git.ask.revert': 'Ask to revert this commit',
  'contextMenu.git.ask.branch': 'Ask to create a branch here',
  'contextMenu.git.draft.explain': (p: { ref: string }) => `Please explain commit ${p.ref}.`,
  'contextMenu.git.draft.revert': (p: { ref: string }) => `Please create a commit that reverts commit ${p.ref} with git revert. Tell me the scope of impact before you proceed.`,
  'contextMenu.git.draft.branch': (p: { ref: string }) => `Please create a new branch from commit ${p.ref}. Suggest a branch name.`,
});

export const t = makeText(ko, en);
