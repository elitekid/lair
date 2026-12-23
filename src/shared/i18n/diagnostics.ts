// Fixed diagnostics report strings under diag for src/backend/diagnostics.ts.
// Backend-only strings fall outside the remote contract. Exclude them from the wire dictionary and fingerprint list. Use only strings with {placeholders}.
// Use formal Korean. Pass engine names, raw logs, paths and original errors through placeholders unchanged. Redaction markers are language-independent.
import { defineKo, defineEn, makeText } from './core';

const ko = defineKo({
  // Header
  'diag.title': '# Lair 진단 자료',
  'diag.none': '없음',
  'diag.head.made': '- 만든 시각: {time} ({offset})',
  'diag.head.included': '- 담은 것: {list}',
  'diag.head.excluded': '- 담지 않은 것: 대화 제목·요청·답, 첨부·결과 파일의 이름과 내용, 진행 기록, 위임 결과 전문, 인계 글, 규칙 파일 내용{left}',
  'diag.head.excludedLeft': ', 고르지 않은 항목({list})',
  'diag.head.redacted': '- 가린 곳: 비밀값 모양 {secrets}곳, 이메일 {emails}곳, 사용자 폴더 경로 {paths}곳. 가림은 자동이라 완벽하지 않습니다. 보내기 전에 직접 확인하세요.',
  'diag.head.noSend': '- 이 앱은 진단 자료를 어디에도 보내지 않습니다. 저장하거나 복사한 뒤 직접 전달하세요.',

  // Section headings
  'diag.section.app': '앱과 운영체제',
  'diag.section.engines': '엔진 상태',
  'diag.section.storage': '기록 저장 상태',
  'diag.section.failures': '최근 실패',
  'diag.section.errors': '이번 실행의 앱 오류',
  'diag.section.settings': '설정',
  'diag.section.workspace': '작업 폴더 경로',
  'diag.section.log': '최근 로그',

  // Engine status
  'diag.state.checking': '확인 중',
  'diag.state.ready': '준비됨',
  'diag.state.missing': '설치 안 됨',
  'diag.state.unsupportedVersion': '지원하지 않는 버전',
  'diag.state.loginRequired': '로그인 필요',
  'diag.state.usageLimit': '사용 한도',
  'diag.state.unknown': '알 수 없음',

  // Accounts
  'diag.account.chatgpt': 'ChatGPT 계정',
  'diag.account.claude': 'Claude 계정',
  'diag.account.apiKey': 'API 키',
  'diag.account.bedrock': 'Bedrock',
  'diag.account.other': '다른 계정',
  'diag.account.none': '계정 없음',

  // Request status
  'diag.status.completed': '완료',
  'diag.status.failed': '실패',
  'diag.status.interrupted': '중단됨',
  'diag.status.unknown': '결과 불명',
  'diag.status.running': '진행 중',
  'diag.status.waitingApproval': '승인 대기',
  'diag.status.stopping': '멈추는 중',
  'diag.status.timeout': '시간 초과',
  'diag.status.stopped': '중지',

  // Failure categories
  'diag.failure.usageLimit': '사용 한도',
  'diag.failure.contextWindow': '대화 길이 초과',
  'diag.failure.retryLater': '서버·연결 문제',
  'diag.failure.auth': '로그인 필요',
  'diag.failure.policy': '정책 차단',
  'diag.failure.sandbox': '격리 실행 오류',
  'diag.failure.other': '기타',

  // App and operating system
  'diag.app.version': '- Lair {version} · {build}',
  'diag.app.versionUnknown': '버전 모름',
  'diag.app.packaged': '설치 버전',
  'diag.app.dev': '개발 실행',
  'diag.app.language': '언어 {locale}',
  'diag.app.localeUnknown': '모름',
  'diag.app.uptime': '- 실행부 가동 {duration}',
  'diag.duration.hm': '{hours}시간 {minutes}분',
  'diag.duration.m': '{minutes}분',

  // Limit window names
  'diag.window.weekly': '주간',
  'diag.window.hours': '{hours}시간',

  // Engine rows
  'diag.engine.line': '- {label}: {parts}',
  'diag.engine.version': '버전 {version}{minimum}',
  'diag.engine.versionMinimum': '(최소 {version})',
  'diag.engine.minimumOnly': '최소 버전 {version}',
  'diag.engine.resetsAt': '한도 해제 예정 {time}',
  'diag.engine.checked': '확인 {time}',
  'diag.engine.limits': '  - 구독 한도 사용: {list}',
  'diag.engine.windowReset': ' · 새로 시작 {time}',
  'diag.engine.limitError': '  - 한도 조회 실패: {error}',
  'diag.engine.detail': '  - 설명: {detail}',
  'diag.engine.empty': '- 엔진 정보 없음',

  // History storage status
  'diag.storage.dir': '- 데이터 폴더: {path}',
  'diag.storage.format': '- 저장 형식 {version} · 기록 파일 {size}(쓰기 기록 {wal}) · 빠른 무결성 검사: {check}',
  'diag.storage.counts': '- 대화 {sessions}개 · 요청 {turns}개 · 대화 폴더 {folders}개 · 대기 요청 {queued}개(멈춘 대기 {held}개) · 보류 중인 결과 {pending}개',
  'diag.storage.error': '- 저장 오류: {error}',
  'diag.storage.statuses': '- 요청 상태: {list}',
  'diag.storage.failureKinds': '- 실패 분류: {list}',

  // Recent failures
  'diag.failures.note': '요청 글·답·대화 제목은 담지 않았습니다. 종류마다 최근 20개까지.',
  'diag.failures.empty': '- 없음',
  'diag.what.turn': '요청',
  'diag.what.delegation': '위임',
  'diag.what.compaction': '문맥 압축',
  'diag.what.summary': '넘길 요약',
  'diag.what.restart': '새로 시작',
  'diag.source.shell': '셸 명령',

  // App errors during this run
  'diag.errors.note': '실행부가 요청을 처리하다 돌려준 오류와, 화면·음성 처리가 끝나 버린 것처럼 주 프로세스가 알린 오류입니다. 메모리에만 두고 앱을 다시 시작하면 비워집니다. 지난 실행의 일은 최근 로그에서 보세요.',
  'diag.errors.empty': '- 없음',
  'diag.errors.unknownKind': '알 수 없는 요청',

  // Settings
  'diag.settings.newChat': '- 새 대화 기본: {value}',
  'diag.settings.autoCompact': '- 자동 문맥 줄이기: {value}',
  'diag.settings.autoCompactOff': '끔',
  'diag.settings.autoCompactTokens': '{value} 토큰',
  'diag.settings.delegation': '- 위임: {value}',
  'diag.settings.claudeMcp': '- 내 Claude Code MCP도 쓰기: {value}',
  'diag.settings.mcp': '- 앱 MCP 서버: {servers}개 중 {enabled}개 켜짐 · Codex 자체 설정 MCP {codex} (명령·주소·환경·헤더 값은 싣지 않습니다)',
  'diag.settings.notifications': '- 운영체제 알림: {value}',
  'diag.on': '켜짐',
  'diag.off': '꺼짐',

  // Workspace path
  'diag.workspace.current': '- 지금 작업 폴더: {path}',
  'diag.workspace.unset': '정하지 않음',
  'diag.workspace.pending': '- 다음 시작에 적용할 폴더: {path}',

  // Recent logs
  'diag.log.dir': '- 로그 폴더: {path}',
  'diag.log.files': '- 파일: {files}',
  'diag.log.filesNone': '아직 없음',
  'diag.log.readError': '- 읽지 못함: {error}',
  'diag.log.tail': '- 마지막 {count}줄(최대 200줄, 줄마다 500자까지). 로그에는 대화 내용을 쓰지 않지만 오류 글에 경로가 섞일 수 있습니다.',
});

const en = defineEn(ko, {
  'diag.title': '# Lair diagnostics',
  'diag.none': 'None',
  'diag.head.made': '- Created: {time} ({offset})',
  'diag.head.included': '- Included: {list}',
  'diag.head.excluded': '- Not included: chat titles, requests, and replies; names and contents of attached and result files; progress logs; full delegation results; handoff text; rule file contents{left}',
  'diag.head.excludedLeft': ', sections not selected ({list})',
  'diag.head.redacted': '- Redacted: {secrets} secret-like values, {emails} email addresses, {paths} user folder paths. Redaction is automatic and not perfect. Check it yourself before sending.',
  'diag.head.noSend': '- This app does not send diagnostics anywhere. Save or copy them, then pass them on yourself.',

  'diag.section.app': 'App and operating system',
  'diag.section.engines': 'Engine status',
  'diag.section.storage': 'Record storage status',
  'diag.section.failures': 'Recent failures',
  'diag.section.errors': 'App errors in this run',
  'diag.section.settings': 'Settings',
  'diag.section.workspace': 'Working folder path',
  'diag.section.log': 'Recent log',

  'diag.state.checking': 'Checking',
  'diag.state.ready': 'Ready',
  'diag.state.missing': 'Not installed',
  'diag.state.unsupportedVersion': 'Unsupported version',
  'diag.state.loginRequired': 'Login required',
  'diag.state.usageLimit': 'Usage limit',
  'diag.state.unknown': 'Unknown',

  'diag.account.chatgpt': 'ChatGPT account',
  'diag.account.claude': 'Claude account',
  'diag.account.apiKey': 'API key',
  'diag.account.bedrock': 'Bedrock',
  'diag.account.other': 'Other account',
  'diag.account.none': 'No account',

  'diag.status.completed': 'Completed',
  'diag.status.failed': 'Failed',
  'diag.status.interrupted': 'Interrupted',
  'diag.status.unknown': 'Result unknown',
  'diag.status.running': 'Running',
  'diag.status.waitingApproval': 'Waiting for approval',
  'diag.status.stopping': 'Stopping',
  'diag.status.timeout': 'Timed out',
  'diag.status.stopped': 'Stopped',

  'diag.failure.usageLimit': 'Usage limit',
  'diag.failure.contextWindow': 'Conversation too long',
  'diag.failure.retryLater': 'Server or connection problem',
  'diag.failure.auth': 'Login required',
  'diag.failure.policy': 'Blocked by policy',
  'diag.failure.sandbox': 'Sandbox error',
  'diag.failure.other': 'Other',

  'diag.app.version': '- Lair {version} · {build}',
  'diag.app.versionUnknown': 'version unknown',
  'diag.app.packaged': 'installed build',
  'diag.app.dev': 'development run',
  'diag.app.language': 'Language {locale}',
  'diag.app.localeUnknown': 'unknown',
  'diag.app.uptime': '- Backend uptime {duration}',
  'diag.duration.hm': '{hours}h {minutes}m',
  'diag.duration.m': '{minutes}m',

  'diag.window.weekly': 'Weekly',
  'diag.window.hours': '{hours}-hour',

  'diag.engine.line': '- {label}: {parts}',
  'diag.engine.version': 'Version {version}{minimum}',
  'diag.engine.versionMinimum': ' (minimum {version})',
  'diag.engine.minimumOnly': 'Minimum version {version}',
  'diag.engine.resetsAt': 'Limit resets {time}',
  'diag.engine.checked': 'Checked {time}',
  'diag.engine.limits': '  - Subscription limit usage: {list}',
  'diag.engine.windowReset': ' · resets {time}',
  'diag.engine.limitError': '  - Limit lookup failed: {error}',
  'diag.engine.detail': '  - Detail: {detail}',
  'diag.engine.empty': '- No engine information',

  'diag.storage.dir': '- Data folder: {path}',
  'diag.storage.format': '- Storage format {version} · record file {size} (write-ahead log {wal}) · quick integrity check: {check}',
  'diag.storage.counts': '- Chats: {sessions} · requests: {turns} · chat folders: {folders} · queued requests: {queued} (held: {held}) · pending results: {pending}',
  'diag.storage.error': '- Storage error: {error}',
  'diag.storage.statuses': '- Request status: {list}',
  'diag.storage.failureKinds': '- Failure types: {list}',

  'diag.failures.note': 'Request text, replies, and chat titles are not included. Up to the 20 most recent of each kind.',
  'diag.failures.empty': '- None',
  'diag.what.turn': 'Request',
  'diag.what.delegation': 'Delegation',
  'diag.what.compaction': 'Context compaction',
  'diag.what.summary': 'Handoff summary',
  'diag.what.restart': 'Fresh start',
  'diag.source.shell': 'Shell command',

  'diag.errors.note': 'Errors the backend returned while handling requests, and errors the main process reported, such as a screen or voice task that ended unexpectedly. They are kept in memory only and cleared when the app restarts. For earlier runs, see the recent log.',
  'diag.errors.empty': '- None',
  'diag.errors.unknownKind': 'Unknown request',

  'diag.settings.newChat': '- New chat default: {value}',
  'diag.settings.autoCompact': '- Automatic context trimming: {value}',
  'diag.settings.autoCompactOff': 'Off',
  'diag.settings.autoCompactTokens': '{value} tokens',
  'diag.settings.delegation': '- Delegation: {value}',
  'diag.settings.claudeMcp': '- Also use my Claude Code MCP: {value}',
  'diag.settings.mcp': '- App MCP servers: {enabled} of {servers} on · Codex own-config MCP {codex} (command, address, environment, and header values are not included)',
  'diag.settings.notifications': '- OS notifications: {value}',
  'diag.on': 'On',
  'diag.off': 'Off',

  'diag.workspace.current': '- Current working folder: {path}',
  'diag.workspace.unset': 'Not set',
  'diag.workspace.pending': '- Folder to apply at next start: {path}',

  'diag.log.dir': '- Log folder: {path}',
  'diag.log.files': '- Files: {files}',
  'diag.log.filesNone': 'None yet',
  'diag.log.readError': '- Could not read: {error}',
  'diag.log.tail': '- Last {count} lines (up to 200 lines, 500 characters per line). The log does not record chat content, but error text may include paths.',
});

export const t = makeText(ko, en);
