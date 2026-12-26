// Wire messages for engine discovery, installation and updates (engine-locate, engine-choice, codex-install, engine-install and requests/engines).
// The backend sends keys and arguments via wire() and WireError for the viewer to localize. Use only strings with {placeholders}, never functions. Use formal Korean (docs/design/ui-voice.md).
// Keep wireSetup.* remote keys stable and add a key when meaning or arguments change.
import { defineKo, defineEn, makeText } from './core';

export const ko = defineKo({
  // Diagnostic result for one candidate, matching the six LOCATE_LABEL values in engine-choice
  'wireSetup.locate.line.missing': '{path} — 없음',
  'wireSetup.locate.line.notExe': '{path} — .exe 파일 아님',
  'wireSetup.locate.line.brokenLink': '{path} — 링크 끊김',
  'wireSetup.locate.line.shim': '{path} — 실행 스크립트만 있음',
  'wireSetup.locate.line.noExec': '{path} — 실행 권한 없음',
  'wireSetup.locate.line.found': '{path} — 찾음',
  'wireSetup.locate.line.packageMissing': '공식 설치본 패키지 — 없음',
  'wireSetup.locate.line.more': '후보가 더 있어 여기까지만 적었습니다.',
  // Login shell PATH read failure as a diagnostic line or a fragment for searched locations
  'wireSetup.locate.shellLine.timeout': '로그인 셸 PATH — 셸 PATH 조회 시간 초과',
  'wireSetup.locate.shellLine.failed': '로그인 셸 PATH — 셸 PATH 조회 실패',
  'wireSetup.locate.shellLine.unsupported': '로그인 셸 PATH — 지원하지 않는 셸({name})',
  'wireSetup.locate.shellLine.platform': '로그인 셸 PATH — 로그인 셸 PATH는 맥·리눅스에서만 읽습니다',
  'wireSetup.locate.shellPart.timeout': '셸 PATH 조회 시간 초과',
  'wireSetup.locate.shellPart.failed': '셸 PATH 조회 실패',
  'wireSetup.locate.shellPart.unsupported': '지원하지 않는 셸({name})',
  'wireSetup.locate.shellPart.platform': '로그인 셸 PATH는 맥·리눅스에서만 읽습니다',
  // Join searched location fragments with ', '. The first includes the introduction.
  'wireSetup.locate.searched.head': '찾아본 곳: 공식 설치 위치 {official}곳',
  'wireSetup.locate.searched.path': 'PATH {count}곳',
  'wireSetup.locate.searched.extra': '추가 위치 {count}곳',
  'wireSetup.locate.searched.shellPath': '로그인 셸 PATH {count}곳',
  'wireSetup.locate.searched.env': '찾아본 곳: 지정한 경로',
  'wireSetup.locate.searched.setting': '찾아본 곳: 저장한 경로',
  'wireSetup.locate.searched.official': '찾아본 곳: 공식 설치 위치',
  // Engine missing guidance (detail). Render searched locations separately.
  'wireSetup.locate.miss': '실행 가능한 {label} 파일을 찾지 못했습니다.',
  'wireSetup.locate.grokUnresolved': 'npm으로 설치한 grok의 실행 파일 압축이 아직 풀리지 않았습니다.',
  'wireSetup.locate.grokShimOnly': 'grok 실행 스크립트만 찾았고 설치 상태는 확인하지 못했습니다.',
  'wireSetup.codex.linkBroken': 'Codex 공식 설치본의 폴더 링크가 실행 파일을 가리키지 않습니다({path}). 끊겼거나 업데이트 중일 수 있습니다. 시작 안내의 공식 설치 명령을 다시 실행해 주세요.',
  'wireSetup.codex.appOnly': 'Codex 앱만 설치되어 있습니다. Lair는 Codex 명령줄 도구(CLI)를 쓰므로 시작 안내의 공식 설치 명령으로 따로 설치해 주세요.',
  'wireSetup.codex.wrapperOnly': 'codex 실행 스크립트(.cmd)만 찾았습니다. npm 설치본이 아니면 실행 파일 위치를 알 수 없습니다. LAIR_NEXT_CODEX_BIN에 실제 codex.exe 경로를 지정해 주세요.',
  'wireSetup.codex.notFound': '실행 가능한 codex.exe를 찾지 못했습니다. 시작 안내의 공식 설치 명령으로 Codex를 설치해 주세요.',
  // Installation and update progress
  'wireSetup.install.jobFallback': '프로세스를 묶어 관리하지 못해 taskkill /T /F 명령으로 관련 프로세스를 모두 종료합니다. 상위 프로세스가 먼저 종료되면 남은 하위 프로세스를 추적할 수 없습니다.',
  'wireSetup.install.outputOmitted': '…(일부 출력 생략)',
  'wireSetup.install.leftover': '정리하지 못한 프로세스가 남아 있습니다.',
  'wireSetup.update.changedBeforeRaise': '업데이트 직전에 설치본이 달라져 여기서 업데이트하지 않았습니다. {text}',
  'wireSetup.update.unverifiedBeforeRaise': '업데이트 직전에 설치본을 확인하지 못해 업데이트하지 않았습니다.',
  'wireSetup.update.cancelMutating': '파일을 바꾸는 중이므로 끝날 때까지 기다려 주세요.',
  'wireSetup.update.otherInstallSearched': '업데이트한 뒤 다른 설치본이 발견됐습니다({path}). 찾아본 곳: {searched}',
  'wireSetup.source.agyGuide': '기본 위치 밖에 설치돼 있어 앱이 업데이트하지 않습니다. 터미널에서 아래 명령으로 업데이트하세요.',
});

export const en = defineEn(ko, {
  'wireSetup.locate.line.missing': '{path} — not found',
  'wireSetup.locate.line.notExe': '{path} — not an .exe file',
  'wireSetup.locate.line.brokenLink': '{path} — broken link',
  'wireSetup.locate.line.shim': '{path} — launcher shim only',
  'wireSetup.locate.line.noExec': '{path} — not executable',
  'wireSetup.locate.line.found': '{path} — found',
  'wireSetup.locate.line.packageMissing': 'Official install package — not found',
  'wireSetup.locate.line.more': 'There are more candidates; the list stops here.',
  'wireSetup.locate.shellLine.timeout': 'Login shell PATH — timed out reading the shell PATH',
  'wireSetup.locate.shellLine.failed': 'Login shell PATH — couldn\'t read the shell PATH',
  'wireSetup.locate.shellLine.unsupported': 'Login shell PATH — unsupported shell ({name})',
  'wireSetup.locate.shellLine.platform': 'Login shell PATH — only read on macOS and Linux',
  'wireSetup.locate.shellPart.timeout': 'timed out reading the shell PATH',
  'wireSetup.locate.shellPart.failed': 'couldn\'t read the shell PATH',
  'wireSetup.locate.shellPart.unsupported': 'unsupported shell ({name})',
  'wireSetup.locate.shellPart.platform': 'login shell PATH is only read on macOS and Linux',
  'wireSetup.locate.searched.head': 'Places checked: official install locations ({official})',
  'wireSetup.locate.searched.path': 'PATH folders ({count})',
  'wireSetup.locate.searched.extra': 'extra folders ({count})',
  'wireSetup.locate.searched.shellPath': 'login shell PATH folders ({count})',
  'wireSetup.locate.searched.env': 'Places checked: the path you specified',
  'wireSetup.locate.searched.setting': 'Places checked: the saved path',
  'wireSetup.locate.searched.official': 'Places checked: official install locations',
  'wireSetup.locate.miss': 'Couldn\'t find a runnable {label}.',
  'wireSetup.locate.grokUnresolved': 'The grok installed with npm hasn\'t unpacked its executable yet.',
  'wireSetup.locate.grokShimOnly': 'Only a grok command shim was found, so the install state couldn\'t be confirmed.',
  'wireSetup.codex.linkBroken': 'The folder link of the official Codex install doesn\'t point to an executable ({path}). It may be broken or mid-update. Run the official install command from the start guide again.',
  'wireSetup.codex.appOnly': 'Only the Codex app is installed. Lair uses the Codex command-line tool (CLI), so install it separately with the official install command from the start guide.',
  'wireSetup.codex.wrapperOnly': 'Only the codex command wrapper (.cmd) was found. Unless it\'s an npm install, the executable\'s location can\'t be known. Set LAIR_NEXT_CODEX_BIN to the real codex.exe path.',
  'wireSetup.codex.notFound': 'Couldn\'t find a runnable codex.exe. Install Codex with the official install command from the start guide.',
  'wireSetup.install.jobFallback': 'Couldn\'t create a job object. Falling back to ending the parent process tree (taskkill /T /F). If the parent exits first, remaining child processes can\'t be tracked.',
  'wireSetup.install.outputOmitted': '…(some output omitted)',
  'wireSetup.install.leftover': 'Some processes couldn\'t be cleaned up and are still running.',
  // Send both messages, {text} for ko and {textEn} for en. Match the ko type because the placeholder check recognizes only one name.
  'wireSetup.update.changedBeforeRaise': 'The install changed just before updating, so no update was run here. {textEn}' as unknown as '업데이트 직전에 설치본이 달라져 여기서 업데이트하지 않았습니다. {text}',
  'wireSetup.update.unverifiedBeforeRaise': 'Couldn\'t verify the install just before updating, so no update was run.',
  'wireSetup.update.cancelMutating': 'Files are being changed. Please wait until it finishes.',
  // Send searched locations as {searched} for ko and {searchedEn} for en. Match the ko type.
  'wireSetup.update.otherInstallSearched': 'A different install was found after updating ({path}). Places checked: {searchedEn}' as unknown as '업데이트한 뒤 다른 설치본이 발견됐습니다({path}). 찾아본 곳: {searched}',
  'wireSetup.source.agyGuide': 'This copy is outside the default location, so Lair does not update it. Run the command below in a terminal to update it.',
});

export const t = makeText(ko, en);
