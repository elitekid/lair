// Korean action and parameter descriptions for the AI action catalog, keyed by channel.kind and parameter path.
// scripts/build-app-actions.mjs writes them to app-actions.json. Array items, union branches and map values add no path segment
// except '*' for map values. The build fails on unknown actions or paths.
export const APP_ACTION_KOREAN: Readonly<Record<string, { doc?: string; args?: Readonly<Record<string, string>> }>> = {
  'app.board-add-image': {
    doc: '이 컴퓨터의 PNG 그림 파일(40 MiB 이하)을 보드 boardId 에 그림 카드로 넣는다(고르기 창 대신 경로 인자); 결과는 cardId 이다.',
    args: {
      boardId: '그림을 넣을 보드 id(boards-list 결과)',
      path: '그림 파일의 이 컴퓨터 절대 경로; PNG 만 받고 링크가 아닌 일반 파일이어야 한다',
    },
  },
  'app.board-capture-screen': {
    doc: '이 컴퓨터 화면·창·영역(target)을 캡처해 보드 boardId 에 그림 카드로 넣는다; 화면 기록 권한이 없으면 거절하며 허용은 사람이 시스템 설정에서 한다(app.board-open-capture-permission 으로 설정 화면을 열 수 있다). 오른쪽 미리보기만 담으려면 app.capture-state 의 previews[].target 을 쓴다(창·화면 target 은 대화까지 담긴다; 셸 screencapture 로 좌표를 찾지 않는다).',
    args: {
      boardId: '그림을 넣을 보드 id(boards-list 결과)',
      target: '화면(display)·창(window)·영역(area); 작업표시줄 같은 부분은 capture-state 의 reserved 띠 strip 이나 그 근처 rect 로 옮겨 area 로 쓴다',
      'target.displayId': 'capture-state 결과 displays 의 id; 생략하면 주 화면',
      'target.windowId': 'board-list-windows 결과 windows 의 id',
      'target.rect': '전역 DIP 좌표 사각형; 한 화면 안에 들어가야 하고 너무 작으면 거절한다',
      'target.strip': '그 화면의 reserved 띠(작업표시줄·Dock·메뉴 막대 자리) 하나; 그 가장자리에 띠가 없으면 거절한다',
    },
  },
  'app.board-list-windows': {
    doc: '캡처·녹화할 수 있는 창 목록(id·name, 썸네일 없음)을 읽는다; Wayland 처럼 시스템 고르기 창을 쓰는 환경이면 picker 가 system 이고 창은 사람이 고른다.',
    args: {
      forRecord: 'true 면 Lair 창도 목록에 넣는다(녹화용); 생략하면 캡처용 목록',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'app.board-open-capture-permission': {
    doc: 'macOS 에서 화면 기록 권한 시스템 설정 화면을 연다(허용은 사람이 누른다); 다른 운영체제는 열 것이 없어 opened 가 false 다.',
  },
  'app.board-record': {
    doc: '이 컴퓨터 화면·창·영역(target)의 영상 녹화(소리 없음, 최대 10분)를 시작해 녹화가 시작되면 바로 돌아오고, 멈춤은 board-record-stop 이 하며 영상은 보드 boardId 에 카드로 저장된다; 늘 사용자 확인 카드를 거치고 화면 기록 권한이 없으면 거절한다. 오른쪽 미리보기만 녹화하려면 app.capture-state 의 previews[].target 을 쓴다(창·화면 target 은 대화까지 담긴다; 셸 screencapture 로 좌표를 찾지 않는다). 화면 픽셀을 녹화하므로 위에 겹친 다른 창은 함께 담긴다.',
    args: {
      boardId: '영상 카드를 넣을 보드 id(boards-list 결과)',
      target: '화면(display)·창(window)·영역(area); 작업표시줄 같은 부분은 capture-state 의 reserved 띠 strip 이나 그 근처 rect 로 옮겨 area 로 쓴다',
      'target.displayId': 'capture-state 결과 displays 의 id; 생략하면 주 화면',
      'target.windowId': 'board-list-windows 결과 windows 의 id',
      'target.rect': '전역 DIP 좌표 사각형; 한 화면 안에 들어가야 하고 너무 작으면 거절한다',
      'target.strip': '그 화면의 reserved 띠(작업표시줄·Dock·메뉴 막대 자리) 하나; 그 가장자리에 띠가 없으면 거절한다',
    },
  },
  'app.board-record-cancel': {
    doc: '영상 녹화를 취소해 영상을 버리고 카드를 만들지 않는다(사용자가 \'녹화 취소\'라고 하면 이것); 녹화 중이 아니거나 저장이 진행 중이면 거절한다.',
  },
  'app.board-record-retry': {
    doc: '저장에 실패해 다시 저장을 기다리는 녹화를 같은 영상으로 다시 저장한다(다시 녹화하지 않는다); 또 실패하면 retryNeeded 이고 기다리는 녹화가 없으면 거절한다.',
  },
  'app.board-record-stop': {
    doc: '진행 중인 영상 녹화를 멈추고 영상을 보드 카드로 저장한다(버리려면 app.board-record-cancel); 저장되면 cardId·durationMs, 저장에 실패하면 retryNeeded 를 돌려주고, 녹화 중이 아니거나 1초 미만이면 거절한다.',
  },
  'app.browser-allow-blocked': {
    doc: '막힌 이동 허용.',
  },
  'app.browser-attach-check': {
    doc: '첨부한 탭 사본 상태 확인.',
    args: {
      attachmentIds: '확인할 탭 사본 첨부 번호 목록',
    },
  },
  'app.browser-attach-image': {
    doc: '탭 화면을 대화에 첨부.',
  },
  'app.browser-attach-tab': {
    doc: '탭 사본을 대화에 첨부.',
  },
  'app.browser-continue-certificate': {
    doc: '인증서 경고를 넘어 계속.',
  },
  'app.browser-import-cancel': {
    doc: '진행 중인 가져오기 취소.',
  },
  'app.browser-import-delete-file': {
    doc: '선택한 가져오기 파일 지우기.',
    args: {
      fileName: '선택 결과에 표시된 파일 이름',
    },
  },
  'app.browser-import-pick': {
    doc: '가져올 파일 경로 선택.',
    args: {
      projectKey: '생략하면 이 대화의 프로젝트(사람 화면과 같은 금고)',
      path: '가져올 CSV 또는 ZIP 파일의 절대 경로',
    },
  },
  'app.browser-import-sources': {
    doc: '가져올 브라우저 프로필 찾기.',
    args: {
      projectKey: '생략하면 이 대화의 프로젝트(사람 화면과 같은 금고)',
    },
  },
  'app.browser-import-start': {
    doc: '로그인과 쿠키 가져오기.',
    args: {
      projectKey: '생략하면 이 대화의 프로젝트(사람 화면과 같은 금고)',
      primaryPassword: 'Firefox 프로필을 열 때 쓸 기본 암호',
    },
  },
  'app.browser-login-answer': {
    doc: '로그인 저장 제안에 응답.',
  },
  'app.browser-login-states': {
    doc: '열린 탭의 로그인 상태 읽기.',
  },
  'app.browser-pdf': {
    doc: '브라우저 탭 하나의 페이지를 PDF 로 이 컴퓨터의 destination 경로에 새 파일로 저장한다(저장 창 대신 경로 인자); 이 대화가 연 AI 탭이나 공유된 탭만 받고 이미 있는 파일은 거절한다.',
    args: {
      tabId: '저장할 브라우저 탭 id(browser_list 결과)',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.browser-permission-answer': {
    doc: '사이트 권한 요청에 응답.',
  },
  'app.browser-print': {
    doc: '브라우저 탭 하나를 기본 프린터로 인쇄 창 없이 바로 인쇄한다(종이를 쓰므로 늘 사용자 확인 카드를 거친다); 이 대화가 연 AI 탭이나 이 대화와 공유된 탭만 받는다.',
    args: {
      tabId: '인쇄할 브라우저 탭 id(browser_list 결과)',
    },
  },
  'app.browser-profile-fill': {
    doc: '선택한 칸에 프로필 채우기.',
    args: {
      on: '미리보기 구역에서 선택한 칸의 순번 목록',
    },
  },
  'app.browser-profile-fill-preview': {
    doc: '프로필로 채울 칸 미리보기.',
  },
  'app.browser-profile-get': {
    doc: '프로필 주소·연락처 원문 읽기.',
  },
  'app.browser-profile-remove': {
    doc: '자동 채우기 프로필 지우기.',
  },
  'app.browser-profile-save': {
    doc: '자동 채우기 프로필 저장.',
    args: {
      rev: '기존 프로필을 바꿀 때 목록에서 본 판 번호',
    },
  },
  'app.browser-share': {
    doc: '대화와 탭 공유 설정.',
    args: {
      on: '공유를 시작하면 참, 해제하면 거짓',
    },
  },
  'app.browser-storage-mode': {
    doc: '미리보기 브라우저 저장 공간 방식을 읽는다(project 프로젝트마다 따로, shared 모든 프로젝트가 함께).',
  },
  'app.browser-takeover': {
    doc: '탭 넘겨받기 또는 돌려주기.',
    args: {
      on: '사람이 넘겨받으면 참, 에이전트에게 돌려주면 거짓',
    },
  },
  'app.browser-vault-code': {
    doc: '2단계 코드 등록.',
    args: {
      path: 'QR 이미지 파일의 절대 경로',
      text: '직접 넣을 base32 시드 또는 otpauth 주소',
    },
  },
  'app.browser-vault-code-remove': {
    doc: '저장한 2단계 코드 지우기.',
  },
  'app.browser-vault-delete': {
    doc: '저장한 로그인 지우기.',
  },
  'app.browser-vault-list': {
    doc: '로그인 목록과 비밀번호·코드 유무를 읽는다.',
    args: {
      projectKey: '생략하면 이 대화의 프로젝트(사람 화면과 같은 금고)',
    },
  },
  'app.build-diagnostics': {
    doc: '앱 진단 자료(앱·엔진·저장소·실패·설정·로그)를 만들어 읽는다(첫 호출은 만들어 첫 쪽과 id 를 주고, 이어 읽기는 id 와 offset 만 넣는다).',
    args: {
      sections: '담을 항목(app·engines·storage·failures·errors·settings·workspace·log); 생략하면 설정 화면의 기본 항목(workspace 제외)',
      id: '이어 읽을 진단 자료 번호(첫 호출 결과의 id); 이때는 다시 만들지 않고 sections 는 무시한다',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'app.capture-shortcut-get': {
    doc: '캡처 보드의 화면 캡처 단축키와 영상 녹화 단축키(record) 설정(켜짐·키 조합·등록 여부)을 읽는다.',
  },
  'app.capture-shortcut-set': {
    doc: '캡처 보드의 화면 캡처 단축키와 영상 녹화 단축키를 켜고 끄거나 키 조합을 바꾼다.',
    args: {
      enabled: '단축키를 쓸지',
      accelerator: '키 조합(예: CommandOrControl+Shift+B); 기본 조합은 읽기 결과의 defaultAccelerator',
      record: '영상 녹화 단축키; 생략하면 지금 값을 그대로 둔다',
      'record.enabled': '녹화 단축키를 쓸지',
      'record.accelerator': '녹화 키 조합; 기본 조합은 읽기 결과 record 의 defaultAccelerator',
    },
  },
  'app.capture-state': {
    doc: '이 컴퓨터 화면 목록·좌표(전역 DIP)와 OS 예약 띠 reserved(작업표시줄·Dock·메뉴 막대), 화면 기록 권한, 시스템 고르기 창 여부, 녹화 중 정보를 읽는다; \'오른쪽 아래 작업표시줄 부분\' 같은 말은 reserved 띠나 그 근처 좌표로 바꿔 target area 로 쓴다. 오른쪽 미리보기(브라우저)만 녹화·캡처할 때는 previews[].target 을 그대로 board-record·board-capture-screen 의 target 으로 넘긴다(보이는 미리보기가 없으면 빈 목록).',
  },
  'app.close-behavior': {
    doc: '창 닫기 설정(quit 끝내기·background 알림 영역에 남기기)을 읽는다.',
  },
  'app.copy-capture': {
    doc: '브라우저 캡처 그림 하나를 이 컴퓨터 클립보드에 그림으로 복사한다; 캡처를 읽지 못하면 거절한다.',
    args: {
      sessionId: '대상 대화 id',
      turnId: '캡처가 든 요청 id',
      captureId: '브라우저 캡처 번호; 그 요청의 브라우저 근거 목록의 captureId',
    },
  },
  'app.delegation-export': {
    doc: '위임 결과 하나를 Markdown 파일로 이 컴퓨터의 destination 경로에 내보낸다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      sessionId: '대상 대화 id',
      delegationId: '내보낼 위임 id(list-delegations 결과)',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.dictation-model-cancel': {
    doc: '받아쓰기 모델 받기를 멈춘다. 이미 받은 부분은 다음에 이어 받는다.',
    args: { model: '받아쓰기 모델 ID(생략하면 선택된 모델)' },
  },
  'app.dictation-model-delete': {
    doc: '이 컴퓨터에서 지정한 받아쓰기 모델과 받다 만 파일을 지운다.',
    args: { model: '받아쓰기 모델 ID(생략하면 선택된 모델)' },
  },
  'app.dictation-model-download': {
    doc: '받아쓰기 모델 받기를 시작하고 즉시 돌아온다. 진행 상황은 app.dictation-model-status로 확인한다.',
    args: { model: '받아쓰기 모델 ID(생략하면 선택된 모델)' },
  },
  'app.dictation-model-status': {
    doc: '선택 모델과 전체 모델 상태, 추천 여부, 받은 용량과 오류, 문장 정리와 단어 설정, 메모리 용량(memoryBytes), GPU 유무(gpu), 디스크 여유 바이트(diskFree)를 읽는다.',
    args: { model: '지정하면 해당 모델 상태를 requestedModel에도 담는다' },
  },
  'app.dictation-model-select': {
    doc: '이 컴퓨터에서 쓸 받아쓰기 모델을 고른다. 받아 둔 모델만 고를 수 있으니 없으면 app.dictation-model-download 로 먼저 받는다.',
    args: { model: '받아쓰기 모델 ID' },
  },
  'app.dictation-model-test': {
    doc: '이미 받은 모델로 WAV 파일을 받아쓰고 원문(text)과 처리 시간(ms)을 돌려준다. 모델 선택은 유지한다.',
    args: { model: '받아쓰기 모델 ID', file: '이 컴퓨터의 PCM 16비트 WAV 파일 절대 경로(최대 30초, 16 MiB)' },
  },
  'app.dictation-settings': {
    doc: '받아쓰기의 군더더기 제거 여부와 단어 표기 목록 중 하나 이상을 바꾼다. 생략한 설정은 유지한다.',
    args: {
      tidy: '군더더기를 제거하려면 참',
      words: '단어 표기 목록 전체(최대 200쌍, 빈 배열로 초기화)',
      'words.heard': '들리는 말(1~80자)',
      'words.written': '대신 쓸 표기(1~80자)',
    },
  },
  'app.export-session': {
    doc: '대화 하나를 Markdown 파일로 이 컴퓨터의 destination 경로에 내보낸다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      sessionId: '대상 대화 id',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.link-handler-set': {
    doc: '이 앱을 lair:// 링크의 운영체제 기본 처리기로 지정한다; 다른 앱의 처리기를 가져올 수 있어 늘 사용자 확인 카드를 거치고 결과는 지금 처리기 상태다.',
  },
  'app.list-restore-leftovers': {
    doc: '복원 뒤 데이터 폴더에 남은 옛 기록 폴더 목록을 읽는다(크기를 훑으니 필요할 때만, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'app.mcp-secret-clear': {
    doc: 'MCP 비밀 값 하나를 이 컴퓨터 보안 저장소에서 지운다; 값을 보거나 넣지는 않으며 되돌릴 수 없고 늘 사용자 확인 카드를 거친다.',
    args: {
      key: '지울 MCP 비밀 이름',
    },
  },
  'app.mcp-secret-set': {
    doc: 'MCP 비밀값 저장.',
    args: {
      value: '지정한 MCP 보관 칸에 저장할 비밀값',
    },
  },
  'app.mcp-secret-status': {
    doc: 'MCP 연결 비밀 값을 이 컴퓨터의 보안 저장소에 저장할 수 있는지 읽는다(available·reason, 값은 없다).',
  },
  'app.note-export': {
    doc: '메모 하나를 Markdown 파일로 이 컴퓨터의 destination 경로에 내보낸다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      id: '내보낼 메모 id(notes-list 결과)',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.provider-key-clear': {
    doc: '연결 계정 하나의 저장된 API 키를 이 컴퓨터 보안 저장소에서 지운다; 키를 보거나 넣지는 않으며 되돌릴 수 없고 늘 사용자 확인 카드를 거친다.',
    args: {
      accountId: '키를 지울 연결 계정 id',
    },
  },
  'app.provider-key-set': {
    doc: '연결 계정 API 키 저장.',
    args: {
      key: '연결 계정에 저장할 API 키',
    },
  },
  'app.provider-key-status': {
    doc: '연결 계정 API 키를 이 컴퓨터의 보안 저장소에 저장할 수 있는지 읽는다(available·reason, 키 값이나 저장된 키 목록은 없다).',
  },
  'app.records-backup': {
    doc: '대화 기록 전체의 백업을 이 컴퓨터의 destination 폴더에 새로 만들고 확인 결과를 돌려준다(폴더 고르기 창 대신 경로 인자); 복원은 app.records-restore 로 예약한다.',
    args: {
      destination: '백업을 만들 이 컴퓨터 폴더의 절대 경로; 이미 있는 폴더여야 한다',
    },
  },
  'app.records-import': {
    doc: '운영 Lair 대화 폴더의 대화를 새 대화로 가져온다(고르기·확인 창 대신 경로 인자, 원본은 읽기만 한다); 늘 사용자 확인 카드를 거치고 같은 폴더로 records-import-inspect 를 먼저 부른다.',
    args: {
      folder: '운영 Lair 대화 폴더의 이 컴퓨터 절대 경로',
      uploads: '첨부 실물이 있는 폴더의 이 컴퓨터 절대 경로; 첨부를 찾을 때만',
    },
  },
  'app.records-import-inspect': {
    doc: '운영 Lair 대화 폴더를 읽기만 해 새로 가져올 대화·건너뛸 대화·첨부 수를 미리 본다(폴더 고르기 창 대신 경로 인자); 아무것도 바꾸지 않는다.',
    args: {
      folder: '운영 Lair 대화 폴더의 이 컴퓨터 절대 경로',
      uploads: '첨부 실물이 있는 폴더의 이 컴퓨터 절대 경로; 첨부를 찾을 때만',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
      resultId: '이어 읽을 때 넘기는 앞 검사 결과의 resultId; 보관한 검사 결과에서 잘라 읽는다',
    },
  },
  'app.records-restore': {
    doc: '백업 폴더를 검사하고 모든 요청이 끝난 뒤 복원과 재시작을 예약한다.',
    args: {
      path: '복원할 백업 폴더의 절대 경로',
    },
  },
  'app.records-restore-inspect': {
    doc: '백업 폴더를 검사해 복원하면 무엇이 되는지 미리 본다(백업 시각·대화 수·크기·빠진 첨부·지금 대화 수); 아무것도 바꾸지 않고 복원 실행은 app.records-restore 로 예약한다.',
    args: {
      path: '백업 폴더의 이 컴퓨터 절대 경로',
      section: 'files 는 백업에 든 파일 목록, tables 는 표별 줄 수; 생략하면 요약',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
      resultId: '이어 읽을 때 넘기는 앞 검사 결과의 resultId; 보관한 검사 결과에서 잘라 읽는다',
    },
  },
  'app.records-result': {
    doc: '마지막 records-import 의 실패 목록을 이어 읽는다(다시 가져오지 않는다); 앱을 다시 켰거나 그 뒤 새로 가져왔으면 거절한다.',
    args: {
      resultId: 'records-import 결과의 resultId',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'app.remote-answer': {
    doc: '다른 계정의 연결 요청에 답한다.',
  },
  'app.remote-check': {
    doc: '설정 화면의 접속 준비 확인을 한 번 한다: 테일스케일 경로 설정을 읽고 저장한 주소마다 응답을 본다; 아무것도 바꾸지 않고 몇 초 걸린다.',
  },
  'app.remote-cloudflare-create': {
    doc: '로그인한 계정에 터널을 만들고 주소(하위 이름.도메인)를 DNS 로 잇는다.',
    args: {
      subdomain: '새 주소의 하위 이름(소문자·숫자·하이픈, 1~63자).',
      domain: '로그인 때 도메인을 읽지 못했을 때(status.zone 이 null)만 쓰는 도메인 이름.',
    },
  },
  'app.remote-cloudflare-delete': {
    doc: '앱이 만든 터널을 지운다: 실행 멈춤 → 앱이 새로 만든 DNS 레코드(이름과 대상이 지금도 맞을 때만) 삭제 → 터널 삭제(다른 연결이 남으면 delete-busy) → 이 PC 의 자격·설정 지움.',
    args: {
      tunnelId: 'remote-cloudflare-status 결과 status.tunnel.id.',
    },
  },
  'app.remote-cloudflare-install': {
    doc: 'cloudflared 고정판(앱이 정한 판)을 받아 앱 사본으로 둔다.',
  },
  'app.remote-cloudflare-login': {
    doc: 'Cloudflare 로그인을 시작하고 기다리지 않고 돌아온다(결과의 status.loginRunning).',
  },
  'app.remote-cloudflare-save-token': {
    doc: 'Cloudflare 터널 토큰 저장.',
    args: {
      token: '저장할 Cloudflare 터널 토큰',
    },
  },
  'app.remote-cloudflare-start': {
    doc: '만든(또는 토큰 갈래의) 터널 실행을 시작하고 다음 앱 시작에도 켜 둔다.',
  },
  'app.remote-cloudflare-status': {
    doc: '이 컴퓨터의 Cloudflare 터널 상태(cloudflared 실행 파일·판, 갈래, 로그인 여부, 터널 id·이름, 공개 주소, 실행 상태·연결 수, 공개 주소 도달)를 읽는다.',
  },
  'app.remote-cloudflare-stop': {
    doc: '터널 실행을 멈추고 다음 앱 시작에는 켜지 않는다.',
  },
  'app.remote-connect': {
    doc: 'Tailscale 신원·연결 코드·접속 암호로 컴퓨터 등록.',
    args: {
      code: '호스트에서 발급한 등록 코드',
    },
  },
  'app.remote-device-full': {
    doc: '등록한 보기 전용 기기에 전체 권한을 준다.',
    args: {
      deviceId: '권한을 올릴 등록 기기 번호',
    },
  },
  'app.remote-device-rename': {
    doc: '등록된 원격 기기 하나의 이름을 바꾼다.',
    args: {
      deviceId: 'remote-devices 결과의 deviceId',
      name: '새 이름; 앞뒤 공백을 뺀 1~80자',
    },
  },
  'app.remote-device-revoke': {
    doc: '원격 기기 하나를 해제한다.',
    args: {
      deviceId: 'remote-devices 결과의 deviceId',
    },
  },
  'app.remote-device-revoke-all': {
    doc: '등록한 원격 기기를 모두 해제한다; 연결이 바로 끊기고 다시 쓰려면 사람이 다시 등록해야 하며 늘 사용자 확인 카드를 거친다.',
  },
  'app.remote-device-view-only': {
    doc: '원격 기기 하나를 보기 전용으로 낮춘다.',
    args: {
      deviceId: 'remote-devices 결과의 deviceId',
    },
  },
  'app.remote-devices': {
    doc: '원격 문 상태(door), 원격 화면 공유 켜짐·보는 중(screen), 해제 안 된 등록 기기 목록(이름·종류·운영체제·권한·마지막 접속, 요청을 보낸 기기는 current)을 읽는다.',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 기기 위치',
    },
  },
  'app.remote-disable': {
    doc: '원격 문 전체를 끈다(등록한 기기는 그대로이고 연결된 기기가 모두 끊긴다); 늘 사용자 확인 카드를 거치고 다시 켜는 것은 app.remote-enable 로 할 수 있다(이것도 늘 확인 카드).',
  },
  'app.remote-enable': {
    doc: '원격 문을 켠다(등록한 기기는 그대로이고 다시 붙을 수 있다); 연결 코드·암호는 결과에 싣지 않으며 늘 사용자 확인 카드를 거친다.',
  },
  'app.remote-host-forget': {
    doc: '이 컴퓨터가 저장해 둔 다른 컴퓨터(호스트) 하나를 목록에서 지운다; 지금 연결 중인 호스트는 거절하고 늘 사용자 확인 카드를 거친다.',
    args: {
      hostId: 'history.list-computers 결과의 computer 값(local 제외)',
    },
  },
  'app.remote-host-options': {
    doc: '폰 알림 전체(pushEnabled)와 잠자기 방지(preventSleep)를 켜고 끈다; 넣은 칸만 바꾸며 다른 컴퓨터·폰에서 시작한 요청은 pushEnabled 만 바꿀 수 있다.',
    args: {
      pushEnabled: '폰 알림 전체를 켤지; 생략하면 그대로',
      preventSleep: '원격 접속이 켜져 있을 때 이 컴퓨터의 잠자기를 막을지; 생략하면 그대로',
    },
  },
  'app.remote-host-rename': {
    doc: '이 컴퓨터의 원격 호스트 이름을 바꾸며, 이름이 바뀌면 원격 문을 다시 켜 연결된 기기가 모두 한 번 끊기고 만들어 둔 등록 코드가 사라진다.',
    args: {
      hostName: '새 호스트 이름; 앞뒤 공백을 뺀 1~80자',
    },
  },
  'app.remote-nearby': {
    doc: 'Tailscale 컴퓨터, SSH 후보와 연결 허용 요청을 조회한다.',
  },
  'app.remote-open-permission-settings': {
    doc: '맥에서 원격 화면에 필요한 권한의 시스템 설정 화면을 연다(허용은 사람이 누른다); 다른 운영체제는 열 것이 없어 opened 가 false 다.',
    args: {
      which: 'screen 은 화면 기록, input 은 손쉬운 사용(원격 조작)',
    },
  },
  'app.remote-pairing-code': {
    doc: '원격 등록 코드를 새로 만든다.',
  },
  'app.remote-reconnect': {
    doc: '연결한 컴퓨터에 다시 연결.',
  },
  'app.remote-reregister': {
    doc: '연결한 컴퓨터에 다시 등록.',
  },
  'app.remote-screen-kick': {
    doc: '지금 원격 화면을 보고 있는 기기를 끊는다.',
  },
  'app.remote-screen-off': {
    doc: '원격 화면 공유를 끈다.',
  },
  'app.remote-screen-on': {
    doc: '이 컴퓨터의 원격 화면 공유를 켠다.',
  },
  'app.remote-ssh-allow-network': {
    doc: '이 컴퓨터가 Windows 이고 지금 망(공용 등)에서 방화벽이 SSH 22번을 막을 때, 관리자 승인 창으로 방화벽 규칙 OpenSSH-Server-In-TCP 를 지금 망 종류까지 넓힌다.',
  },
  'app.remote-ssh-connect': {
    doc: '이미 등록된 SSH 호스트(SSH 접속 정보가 있는 호스트) 하나에 연결하고 그 컴퓨터의 새 창을 연다(앱을 다시 시작하지 않고 열린 창은 그대로 둔다).',
    args: {
      hostId: '등록된 호스트의 번호(hostId).',
    },
  },
  'app.remote-ssh-enable': {
    doc: '이 컴퓨터 SSH 서버 켜기를 시작한다.',
  },
  'app.remote-ssh-key-add': {
    doc: '공개키 한 줄을 이 컴퓨터에 들어올 수 있는 기기 키로 넣는다.',
    args: {
      publicKey: '공개키 한 줄(ssh-ed25519 AAAA...).',
      deviceName: '기기 이름',
    },
  },
  'app.remote-ssh-key-create': {
    doc: '이 컴퓨터가 다른 컴퓨터에 SSH 로 붙을 때 쓰는 앱 키가 없으면 만들고 공개키 한 줄(publicKey)을 돌려준다(created 는 이번에 만들었는지).',
  },
  'app.remote-ssh-key-remove': {
    doc: 'Lair 가 넣은 기기 키 하나를 지운다(remote-ssh-keys 결과의 id).',
    args: {
      id: 'remote-ssh-keys 결과의 id',
    },
  },
  'app.remote-ssh-keys': {
    doc: 'Lair 가 이 컴퓨터 authorized_keys 에 넣은 기기 키 목록(id·이름·키 종류)을 읽는다.',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'app.remote-ssh-public-key': {
    doc: '이 컴퓨터가 다른 컴퓨터에 SSH 로 붙을 때 쓰는 앱 키의 공개키 한 줄(publicKey)을 읽는다; 아직 만들지 않았으면 null 이고 만들지 않으며 개인키는 싣지 않는다.',
  },
  'app.remote-ssh-register': {
    doc: 'SSH 링크 또는 manual의 접속 후보와 등록 코드로 컴퓨터를 등록한다.',
    args: {
      link: '등록 코드가 든 SSH 연결 링크',
      password: '첫 연결 때 요청받은 원격 OS 계정 암호',
    },
  },
  'app.remote-ssh-status': {
    doc: '이 컴퓨터 OS 의 SSH 서버 상태(state on·off·missing·unknown, 127.0.0.1:22 접속 여부 listening, platform, Windows 의 방화벽 도달 firewall·blockedProfiles)를 읽는다.',
  },
  'app.remote-status': {
    doc: '원격 접속의 지금 상태(문 상태·호스트 이름·주소·통로·알림과 잠자기 방지·화면 공유·권한·마지막 접속·기기 수)를 읽는다; 연결 코드·접속 암호·기기 신원은 없다.',
  },
  'app.remote-tailscale-serve': {
    doc: '이 컴퓨터 Tailscale 설정의 HTTPS 입구(기본 443)를 Lair 로 열거나(on true: tailscale serve --bg --https=<포트> http://127.0.0.1:<수신 포트>) 닫는다(on false: tailscale serve --https=<포트> --set-path=/ off).',
    args: {
      on: 'true 면 열기, false 면 닫기',
      servePort: '이 컴퓨터 Tailscale 의 https 포트.',
    },
  },
  'app.remote-tailscale-state': {
    doc: '이 컴퓨터 Tailscale 의 지금 상태(phase·주소·servePort·owned·httpsAllowed·needsHuman)를 읽는다.',
  },
  'app.remote-tailscale-up': {
    doc: '이 컴퓨터 Tailscale 켜기·로그인 시작(인자 없는 tailscale up).',
  },
  'app.remote-update-address': {
    doc: '연결할 컴퓨터 주소 변경.',
  },
  'app.remove-restore-leftover': {
    doc: '복원 뒤 남은 옛 기록 폴더 하나를 지운다.',
    args: {
      name: 'list-restore-leftovers 결과의 name',
    },
  },
  'app.restart': {
    doc: '모든 실행 중 요청이 끝난 뒤 앱을 다시 시작하도록 예약한다.',
  },
  'app.restart-cancel': {
    doc: '재시작·업데이트 적용·복원 예약을 취소한다.',
  },
  'app.runner-register': {
    doc: '이 컴퓨터의 OS 로그인 시 Lair 자동 실행을 등록하거나 해제합니다.',
    args: {
      on: '참이면 등록하고 거짓이면 해제합니다.',
    },
  },
  'app.runner-status': {
    doc: '로그인 시 자동 실행 상태와 켜진 로컬 작업 수, 마지막 공백을 읽습니다.',
  },
  'app.save-capture': {
    doc: '브라우저 캡처 그림 하나를 이 컴퓨터의 destination 경로에 새 파일로 저장한다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      sessionId: '대상 대화 id',
      turnId: '캡처가 든 요청 id',
      captureId: '브라우저 캡처 번호; 그 요청의 브라우저 근거 목록의 captureId',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.save-diagnostics': {
    doc: '앱 진단 자료를 Markdown 파일로 이 컴퓨터의 destination 경로에 저장한다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      id: '저장할 진단 자료 번호(build-diagnostics 결과의 id); 생략하면 기본 항목으로 새로 만든다',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.save-file-copy': {
    doc: '대화의 파일(첨부·결과 파일 등)을 이 컴퓨터의 destination 경로에 사본으로 저장한다(저장 창 대신 경로 인자); 이미 있는 파일은 덮어쓰지 않고 거절한다.',
    args: {
      target: '저장할 파일 대상; 파일 보기·내려받기 결과의 target 과 같은 모양',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.save-version-copy': {
    doc: '결과물 파일의 지난 판 하나를 이 컴퓨터의 destination 경로에 사본으로 저장한다(저장 창 대신 경로 인자); 지금 작업 파일 자신은 고를 수 없고 이미 있는 파일은 거절한다.',
    args: {
      folder: '판 기록이 있는 프로젝트 폴더',
      path: '그 폴더 안 파일 경로',
      versionId: '저장할 판 번호',
      destination: '저장할 새 파일의 이 컴퓨터 절대 경로; 부모 폴더가 있어야 하고 같은 이름이 이미 있으면 거절한다',
    },
  },
  'app.set-close-behavior': {
    doc: '창 닫기 설정을 바꾼다.',
    args: {
      mode: 'quit 는 창을 닫으면 앱을 끝내고, background 는 알림 영역에 남긴다',
    },
  },
  'app.theme-asset-stage': {
    doc: '꾸미기 테마에 쓸 파일을 이 컴퓨터에 10분 동안 임시로 맡기고 assetId 를 돌려준다.',
    args: {
      path: '그림·아이콘(svg·json)·고지 글(txt·md) 파일의 이 컴퓨터 절대 경로; 이 요청을 보낸 대화의 작업 폴더 안이어야 하고 링크는 거절한다',
      files: '장면(html)에만: 함께 담을 동봉 파일의 상대 경로 목록(HTML 파일 폴더 기준)',
    },
  },
  'app.theme-export-file': {
    doc: '사용자 테마를 .lairtheme 파일로 저장하고 기록한 경로를 돌려줍니다.',
    args: {
      themeId: 'screen.theme-read에서 확인한 테마 ID',
      path: '작업 폴더나 결과 폴더 안의 절대 경로(생략하면 결과 폴더에 테마 이름으로 저장)',
    },
  },
  'app.theme-import-file': {
    doc: '테마 파일 미리보기에서 확인한 테마를 승인 후 새 항목으로 추가합니다.',
    args: {
      packageId: 'theme-import-file-inspect에서 받은 패키지 ID',
      name: '가져올 테마의 이름(생략하면 패키지의 이름 사용)',
    },
  },
  'app.theme-import-file-inspect': {
    doc: '이 대화의 작업 폴더 안에서 테마 파일을 검사하고 그림 데이터 없이 견본·라이선스·packageId를 돌려줍니다.',
    args: {
      path: '이 대화의 작업 폴더 안에 있는 일반 테마 파일의 절대 경로',
    },
  },
  'app.ui-theme': {
    doc: '이 기기의 화면 테마(밝기 선택·실제 밝기·대화 색 표시)를 읽는다.',
  },
  'app.update-apply': {
    doc: '받아 둔 새 판을 모든 실행 중 요청이 끝난 뒤 적용하도록 예약한다.',
  },
  'app.update-cancel': {
    doc: '진행 중인 업데이트 확인·내려받기나 다른 창의 업데이트 때문에 미룬 확인을 취소한다.',
  },
  'app.update-check': {
    doc: '새 앱 판이 있는지 확인하고, 받아 둔 새 판이 지금 게시된 판과 다르거나 없어졌으면 지운다(화면의 확인 단추와 같다).',
  },
  'app.update-download': {
    doc: '받을 수 있는 새 판 내려받기를 시작하고 기다리지 않고 돌아온다(결과는 started:true 와 받는 중 상태).',
  },
  'app.update-status': {
    doc: '앱 업데이트 상태(새 판 여부·내려받기 진행·마지막 오류)를 읽는다.',
  },
  'boards.board-add-text': {
    doc: '보드에 글 카드를 더한다.',
  },
  'boards.board-attach': {
    doc: '그림 카드를 이 대화 입력창의 대기 첨부로 넣는다; 넣은 그림은 사용자가 다음에 보내는 글에 함께 붙어 가므로 사용자가 대화에 붙여 달라고 할 때만 쓰고, 그림을 보기만 하려면 board-read 의 file 을 읽는다(결과는 전체 수 addedCount·skippedCount 와 앞부분 added·skipped 목록이다).',
  },
  'boards.board-clip-frames': {
    doc: '영상 카드의 한 구간에서 사진을 고르게 뽑아 원본 크기 JPEG 파일 경로와 시각을 돌려준다.',
    args: {
      fromMs: '구간 시작(영상 안 밀리초, 0 이상)',
      toMs: '구간 끝(영상 안 밀리초, fromMs 보다 커야 한다)',
      count: '뽑을 사진 수(1~8, 생략하면 4); 구간을 이 수로 똑같이 나눈 조각의 가운데 시각에서 뽑는다',
    },
  },
  'boards.board-create': {
    doc: '새 보드를 만든다.',
  },
  'boards.board-delete': {
    doc: '보드를 지운다.',
  },
  'boards.board-delete-cards': {
    doc: '카드를 지운다.',
  },
  'boards.board-duplicate': {
    doc: '보드를 카드와 함께 복제한다.',
  },
  'boards.board-move': {
    doc: '카드 여러 장의 위치·크기·겹침 순서를 옮기고, rev 가 다른 카드는 옮기지 않고 conflicts 로 돌려준다(전체 수는 appliedCount·conflictCount, 목록은 잘릴 수 있다).',
    args: {
      cards: '카드마다 id·x·y·w·h·z 와 rev; rev 는 board-read 로 읽을 때 본 값이고 다르면 그 카드는 충돌이다',
    },
  },
  'boards.board-read': {
    doc: '보드 머리와 카드 쪽을 읽고 입력창은 건드리지 않는다(글은 앞 300자); 그림은 카드의 file(절대 경로), 영상은 folder 와 frames 의 file 을 이은 경로를 파일 읽기 도구로 연다; framesTruncated 면 장면이 덜 실려 cardId 로 이어 읽는다.',
    args: {
      cardId: '주면 그 카드만 offset 부터 이어 읽는다(글 카드는 UTF-16 글자 위치, 영상 카드는 장면 위치); 결과에 nextOffset 이 있으면 그 값을 offset 에 넣어 다시 부른다',
      offset: 'cardId 가 없으면 카드 위치, 있으면 글 글자 위치(영상 카드는 장면 위치); 이어 읽기는 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'boards.board-rename': {
    doc: '보드 이름을 바꾼다.',
  },
  'boards.board-restore-cards': {
    doc: '지운 카드를 되살린다(지운 지 10분 안의 것만).',
  },
  'boards.board-save-text': {
    doc: '글 카드의 글을 통째로 바꿔 저장한다(나중 저장이 이긴다).',
  },
  'boards.board-transfer': {
    doc: '카드를 다른 보드로 옮긴다.',
  },
  'boards.boards-list': {
    doc: '보드 목록(위치 순).',
  },
  'bridge.attachFolderFiles': {
    doc: '다른 폴더 보기에서 고른 파일(root 안 일반 파일, 1~16개)을 대화에 붙인다.',
  },
  'bridge.attachText': {
    doc: '터미널 출력 같은 글을 텍스트 파일 사본으로 첨부한다.',
  },
  'bridge.searchSessions': {
    doc: '대화 제목·작업 폴더와 요청·답·추가 지시·첨부·결과 파일·위임 지시문에서 찾는다.',
  },
  'bridge.sessionTurns': {
    doc: '한 대화의 요청 일부를 대화 순서대로 받는다.',
  },
  'changes.attachment-attach': {
    doc: '보관 사본 첨부를 대상 대화의 새 첨부로.',
  },
  'changes.generated-attach': {
    doc: 'Codex 생성 그림의 바이트 사본을 대상 대화 첨부로.',
  },
  'changes.git-settings-author': {
    doc: '커밋 작성자 바꾸기(변경 묶음).',
  },
  'changes.git-settings-check': {
    doc: '연결 확인: 그 호스트를 원격으로 쓰는 등록 프로젝트 하나로 git ls-remote --heads 한 번.',
  },
  'changes.git-settings-gh': {
    doc: 'gh 로그인 계정 바꾸기·로그아웃(변경 묶음).',
  },
  'changes.git-settings-gh-link': {
    doc: 'GitHub 로그인으로 Git 연결(gh auth setup-git).',
  },
  'changes.git-settings-install': {
    doc: '설치 도우미: 맥 git 은 운영체제 설치 창을 띄우고, 그 밖은 터미널에 넣을 명령이나 공식 페이지를 돌려준다.',
  },
  'changes.git-settings-ssh-key': {
    doc: '공개키 하나 읽기.',
  },
  'changes.link-issue': {
    doc: '이슈에서 시작한 대화에 이슈를 남긴다(변경 묶음).',
  },
  'changes.pr-create': {
    doc: 'PR 만들기(변경 묶음).',
  },
  'changes.read-check-log': {
    doc: '저장된 PR 기록의 검사 하나의 실패 로그.',
    args: {
      offset: '읽기 시작 글자 위치(UTF-16); 안 주면 로그 끝 쪽이고, 앞부분은 0 부터 주어 결과의 nextOffset 으로 이어 읽는다',
    },
  },
  'changes.read-file-version': {
    doc: 'base 가 없으면 그 판의 직전 기록과 견준다.',
  },
  'changes.read-file-version-image': {
    doc: '그림 판 나란히 보기.',
  },
  'changes.read-git-settings': {
    doc: '설정 Git 페이지 읽기.',
  },
  'changes.read-github': {
    doc: 'seen 이 참이면 그 폴더 헤드 PR 들의 미확인 검사 완료 사건을 본 것으로 적는다.',
  },
  'changes.read-issue': {
    doc: '이슈 하나(본문 1만 자까지)',
  },
  'changes.read-issues': {
    doc: '기준 저장소의 열린 이슈 목록.',
  },
  'changes.read-pr-draft': {
    doc: 'PR 만들기 보기.',
  },
  'changes.read-pr-reviews': {
    doc: 'PR 의 리뷰 스레드와 리뷰 본문(읽기만)',
  },
  'changes.revert-file': {
    doc: 'stage-file의 version: 비교를 본 작업 파일 판.',
  },
  'changes.save-browser-record': {
    doc: '브라우저 동작 기록을 HTML 파일 하나로 그 대화 작업 폴더에 새 이름으로 저장.',
  },
  'changes.save-generated-image': {
    doc: 'Codex 생성 그림을 대화 작업 폴더에 덮어쓰지 않는 새 이름으로 저장.',
  },
  'changes.version-attach': {
    doc: '고른 판의 바이트 사본을 그 대화의 첨부로 만든다(지금과 같아도 사본).',
  },
  'common-memory.add': {
    args: {
      expiresAt: '끝나는 시각(UTC ISO).',
      engines: '받을 엔진. 더할 때 생략하면 모든 엔진, 고칠 때 생략하면 그대로, null 이면 모든 엔진.',
      enabled: 'false 면 지우지 않고 끈다.',
      title: '목록에 보이는 짧은 이름. 엔진에는 보내지 않는다.',
    },
  },
  'common-memory.edit': {
    doc: 'expiresAt: 안 주면 그대로, null 이면 없앤다, 문자열이면 바꾼다(이미 지난 시각이면 거절).',
    args: {
      text: '생략하면 글을 그대로 둔다.',
      engines: '받을 엔진. 더할 때 생략하면 모든 엔진, 고칠 때 생략하면 그대로, null 이면 모든 엔진.',
      enabled: 'false 면 지우지 않고 끈다.',
      title: '목록에 보이는 짧은 이름. 엔진에는 보내지 않는다.',
    },
  },
  'common-memory.expire': {
    doc: '지금 시각으로 끝낸다(지우지 않는다, 판이 오른다).',
  },
  'common-memory.extend': {
    doc: '끝나는 시각을 바꾼다(연장·되살리기).',
  },
  'common-memory.list': {
    doc: '기억 목록(결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '항목 위치; 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'common-memory.list-log': {
    doc: '기억 변경 기록(최근 limit 개 안에서, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '항목 위치; 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'common-rules.read': {
    args: {
      scope: '생략하면 범위마다 revision·blockCount 요약, 지정하면 blockIndex의 글을 쪽으로 읽는다.',
      blockIndex: '0부터 시작, 기본 0',
      revision: '이어 읽을 때 앞 결과의 revision, 판이 바뀌면 changed와 함께 처음부터 준다.',
    },
  },
  'common-rules.save': {
    doc: '범위의 블록 목록을 저장한다.',
    args: {
      blocks: '전체 목록을 순서대로 보낸다, engines 생략은 모든 엔진, enabled 생략은 켜짐.',
      link: '전역 파일 연결.',
      file: '전역 파일 만들기(null) 또는 읽은 판 고치기.',
      text: '예전 화면 호환용, blocks 대신 text와 engines를 함께 주면 첫 블록만 고친다.',
    },
  },
  'history.find-in-session': {
    doc: '대화 안에서 검색어가 든 요청을 찾아 목록(items)으로 준다.',
    args: {
      query: '찾을 글(200자 안).',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 요청 번호 목록의 위치',
    },
  },
  'history.list-account-models': {
    doc: '연결 계정(사용자 지정·로컬 공급처)의 모델 id 목록을 읽는다(저장한 설정의 모델 목록 주소에 GET 하나를 보내며 저장하지 않는다, 키는 결과에 없다, API 키 전용 계정은 거절된다; query 는 부분 일치).',
    args: {
      query: '모델 id 에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-attention': {
    doc: '전체 대화의 확인할 일(승인·질문·실패·보류·결과·위임 대기·계획·검사·예약·예산)을 읽는다(kind·sessionId 로 거르고, 승인 대기는 request.respond-approval 에 넘길 approvalId·attemptId 를 함께 준다(명령 전문은 없다); 결과에 nextOffset 이 있으면 offset 으로 이어 읽는다).',
    args: {
      attentionKind: '확인할 일 종류만(approval·question·failed·unknown·held·result·delegation(위임 명령 승인 대기만)·plan·checks·schedule·budget); 동작 이름 칸 kind 와 겹치지 않게 attenti…',
      sessionId: '이 대화의 것만. 생략하면 전체 대화',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-chat-folders': {
    doc: '대화 정리 폴더의 번호·이름·경로 목록을 읽는다(request.move-session-folder 의 folderId 를 찾을 때; query 는 이름·경로 부분 일치, 결과에 정리 폴더 기본 위치 folderRoot 가 있다).',
    args: {
      query: '이름·경로에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-children': {
    doc: '부모 대화의 직계 하위 대화 목록을 읽는다(상태 running·waiting·held·failed·idle, 보류 개수·사유, 마지막 오류).',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-computers': {
    doc: '이 컴퓨터와 등록한 컴퓨터 목록을 읽는다(computer 값·이름·연결 상태·확인할 일 수 waiting, 다른 컴퓨터마다 지금 받을 수 있는 복사 종류 transferKinds 와 설정 비교 지원 settingsCompare; 다른 컴퓨터 대화는 이 computer 값으로 bridge.searchSessions·request.send 에 넘긴다; 결과에…',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-delegations': {
    doc: '위임 목록을 최신 먼저 읽는다(상태·모드·실행 계정·지시문 앞부분·승인 대기·적용 대기(후보 하나)·후보 고르기 대기(여럿)·적용 예약·후보별 attemptId·토큰 사용량 usage·걸린 시간 durationMs·지운 직계 하위의 위임 removed(결과 글은 read-delegation 에 그 행의 sessionId·id); sessionId 를 안 …',
    args: {
      sessionId: '이 대화의 위임만(없는 대화면 오류)',
      delegationId: '이 위임 하나만(sessionId 의 대화에서 찾고, waiting 을 생략하면 상태와 상관없이 준다)',
      waiting: 'true 면 대기 중인 것만',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-effects': {
    doc: '실제 효과 기록을 새것부터 읽는다.',
    args: {
      scheduleId: '이 작업이 남긴 효과만',
      actorKind: '이 주체 종류만: person·ai·task',
      action: '이 동작 이름만(정확히 일치, 예: local-command, schedule-save)',
      from: '이 시각(ISO) 이후 것만',
      to: '이 시각(ISO) 이전 것만',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-file-sessions': {
    doc: '파일이 있는 대화 목록을 최근 파일순으로 읽는다(결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-project-groups': {
    doc: '프로젝트 그룹 목록(번호·이름·순서·소속 프로젝트 번호와 이름)과 저장한 프로젝트 필터 목록(번호·이름·조건)을 읽는다(request.update-project-group·delete-project-group·set-project-group·update-project-filter·delete-project-filter 의 번호를 찾을 때; 그룹 없는 프로…',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-projects': {
    doc: '등록한 프로젝트의 번호·이름·경로 목록을 읽는다(대화 소속 바꾸기 request.set-session-project 의 projectId 를 찾을 때; query 는 이름·경로 부분 일치, 결과에 nextOffset 이 있으면 offset 으로 이어 읽는다).',
    args: {
      query: '이름·경로에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-schedules': {
    doc: '예약 목록을 요약해 읽는다(이름·주기 종류·엔진·모델·폴더·다음 시각·마지막 실행·읽지 않은 실패·프롬프트 앞부분; query 는 이름·프롬프트 부분 일치, 한 예약의 전체는 read-schedule).',
    args: {
      query: '이름·프롬프트에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-session-files': {
    doc: '대화의 첨부·결과 파일 목록을 최신 먼저 읽는다(거른 전체를 쪽으로 준다: items·total·offset·nextOffset·matched·broken; total·matched 는 거른 전체 수, broken 은 열 수 없는 파일 수; nextOffset 이 있으면 offset 으로 이어 읽는다; 보관한 대화 첨부 사본의 path 는 확장자가 없으니 읽기만 하고 형식은 name 으로 판단한다).',
    args: {
      sessionId: '이 대화의 파일만. 생략하면 전체 대화(임시 대화 제외)',
      filter: '거르기: 파일 이름 query, 출처 source, 종류 kind(image 등), 깨진 것 숨기기 hideBroken, 어느 대화도 안 쓰는 사본만 unused',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.list-tags': {
    doc: '앱 전체 대화 태그 목록의 번호·색·직접 붙인 이름·표시 이름을 읽는다(request.update-tag·delete-tag·set-session-tag 의 tagId 를 찾을 때; 이름이 없으면 표시 이름은 그 색의 영어 기본 이름이다).',
    args: {
      sessionId: '이 대화에 붙은 태그 번호를 결과의 tagId 로 함께 받는다(없는 대화면 오류)',
    },
  },
  'history.list-worktrees': {
    doc: '작업트리·격리 사본 목록을 읽는다(종류·준비 단계 stage·브랜치·폴더·원본·연결 대화·준비 명령과 실패 이유·PR; 준비 출력은 request.worktree-prep-view 의 action \'output\' 으로 읽는다; worktreeId 는 정확히 일치, query 는 폴더·브랜치 부분 일치).',
    args: {
      worktreeId: '이 번호의 것만',
      query: '폴더 경로·브랜치에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'history.read-compaction': {
    doc: 'Context 압축 뒤 엔진이 이어 가는 요약 글 전문을 읽는다(긴 글은 나눠 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      compactionId: '압축 기록 번호',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'history.read-delegation': {
    doc: '위임의 지시문·결과 글을 읽는다(기본은 결과, 긴 글은 나눠 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      delegationId: '위임 번호',
      part: '읽을 부분: task 지시문, result 결과(기본), partial 끝나기 전 부분 결과, activity 엔진이 보고한 작업자 도구 실행 목록(한 건에 한두 줄)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'history.read-delivery': {
    doc: '요청 앞에 실어 보낸 위임 결과 글 전문을 읽는다(긴 글은 나눠 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      turnId: '결과 글이 실린 요청 번호',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'history.read-handoff': {
    doc: '요청 앞에 실어 보낸 인계 글 전문을 읽는다(긴 글은 나눠 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      turnId: '인계 글이 실린 요청 번호',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'history.read-schedule': {
    doc: '예약 한 개를 읽는다(part: prompt 프롬프트 전문(기본), runs 실행 기록, trigger 주기·GitHub·끝 조건 등 JSON 글; 결과에 nextOffset 이 있으면 offset 으로 이어 읽는다).',
    args: {
      part: '읽을 부분: prompt 프롬프트(기본), runs 실행 기록 목록, trigger 주기·GitHub 상태·대화 연결·끝 조건·격리·예산·사전 검사 유무',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; prompt·trigger 면 글자 위치(UTF-16), runs 면 항목 위치',
    },
  },
  'history.read-turn': {
    doc: '지난 요청 하나의 원문을 읽는다: 사용자가 보낸 글(prompt, 중간에 덧붙인 지시 포함) 또는 AI 의 최종 답(answer, 기본).',
    args: {
      turnId: '읽을 요청 번호',
      part: '읽을 부분: prompt 사용자 글, answer AI 최종 답(기본)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'history.remove-unused-files': {
    doc: '어느 대화도 쓰지 않는 파일 사본을 지운다.',
    args: {
      targets: '지울 사본 목록(500개 이하); list-session-files 의 filter {unused:true} 결과 항목에서 sessionId·attachmentId·name 을 그대로 쓴다',
    },
  },
  'history.save-draft': {
    doc: '대화의 입력칸 초안을 저장한다(보내기가 아니다; 읽은 판 번호를 expectedRevision 에 넣고 판이 다르면 충돌 오류).',
    args: {
      text: '초안 글 전체(50,000자 이하)',
      expectedRevision: 'session-state 로 읽은 초안 판 번호; 다르면 충돌 오류이고 오류에 지금 판 번호가 있다',
    },
  },
  'history.session-state': {
    doc: '다른 대화의 상태를 요약해 읽는다(제목·엔진·모델·다음 요청 계정(accountId·accountName, 엔진 기본 계정이면 accountDefault:true)·작업 폴더·실행 중·잠김·요청 수와 최근 요청 번호·직접 위임(위임 대기 목록은 list-delegations)·사용량 합계(본 엔진 요청만, 위임 제외)·인계 예정(handoff.state …',
    args: {
      part: 'queue 면 초안 글 대신 대기 항목 목록(번호·상태·지시 글 앞부분·보류 사유·기다리는 대상); 안 주면 초안 글',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; part 를 안 주면 초안 글의 글자 위치(UTF-16), part 가 queue 면 항목 위치',
      itemId: 'part 가 queue 일 때 주면 목록 대신 그 대기 항목 하나의 지시 글 전문을 textOffset 부터 읽는다',
      textVersion: 'itemId 로 이어 읽을 때 앞 결과의 textVersion; 그사이 글이 바뀌었으면 changed 와 함께 처음부터 준다',
      textOffset: '본문 글자 위치(UTF-16); 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'memory.forget': {
    doc: '판이 그대로일 때만 색인 줄을 빼고 파일을 지운다.',
  },
  'memory.read': {
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
      version: '이어 읽을 때 앞 결과의 version; 지금 파일 판과 다르면 changed 와 함께 첫 쪽부터 준다',
    },
  },
  'notes.note-delete': {
    doc: '메모를 지운다.',
  },
  'notes.note-read': {
    doc: '메모 한 개를 읽는다(긴 본문은 나눠 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '본문 글자 위치(UTF-16); 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'notes.note-save': {
    doc: '메모 본문 전체를 저장한다(읽었던 판 번호를 expectedRevision 에 넣고 판이 다르면 충돌 오류).',
    args: {
      expectedRevision: '새 메모는 0, 아니면 note-read 로 읽은 revision 을 그대로 넣는다; 다르면 충돌 오류이고 오류에 지금 판 번호가 있다',
    },
  },
  'notes.notes-list': {
    doc: '메모 목록(최근 수정 순, 본문 없이 제목·글자 수, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '항목 위치; 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'notes.notes-search': {
    doc: '제목·본문에서 글을 찾는다(대소문자 무시, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '항목 위치; 결과의 nextOffset 값을 그대로 넣는다',
    },
  },
  'project-files.trash': {
    doc: 'restoreOp: 되돌리기 작업이 지움 항목을 옮기는 요청이면 그 작업 번호.',
  },
  'project-rules.read': {
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
      version: '이어 읽을 때 앞 결과의 version; 지금 파일 판과 다르면 changed 와 함께 첫 쪽부터 준다',
    },
  },
  'project-rules.write': {
    doc: '없는 파일은 빈 파일의 판으로 읽고, 그 판으로 저장하면 새로 만든다.',
  },
  'request.account-create': {
    doc: '추가 계정 만들기·로그인·해제·삭제.',
    args: {
      'provider.auth': 'Claude custom만(기본 bearer)',
      'provider.api': 'Grok custom만(기본 chat_completions)',
    },
  },
  'request.account-credit-use': {
    doc: '계정의 \'한도 뒤 크레딧 사용\'을 켜거나 끈다(Codex 만).',
  },
  'request.account-delete': {
    doc: 'replacement: 지우려는 계정이 지금 새 대화 기본이면 필수(\'default\' 엔진 로그인 | 계정 번호 | null 기본 없음).',
  },
  'request.account-provider-update': {
    doc: '연결 계정의 모델 목록·키 필요 여부 고치기, 주소에서 모델 목록 불러오기.',
  },
  'request.account-rename': {
    doc: '계정 이름 변경.',
  },
  'request.account-reset-credit': {
    doc: '계정의 Codex 한도 초기화권 하나를 지금 쓴다.',
  },
  'request.add-project': {
    doc: '프로젝트 등록·해제.',
  },
  'request.attachment-clip-remove': {
    doc: '대화의 영상 캡처 묶음 하나(clipId)를 입력창에서 통째로 뺍니다.',
  },
  'request.attachment-scene-set': {
    doc: '입력창의 영상 캡처 장면 하나(attachmentId)를 보내지 않게 빼거나(included false) 도로 넣습니다(included true).',
  },
  'request.auto-compact-read': {
    doc: '자동 압축 기준을 층별로 읽는다(읽기만).',
  },
  'request.branch-change': {
    doc: '브랜치 만들기(지금 커밋에서, 커밋 안 한 변경은 그대로)·전환·이름 바꾸기(from 이 없으면 지금 브랜치).',
  },
  'request.branch-create': {
    doc: '갈래 만들기.',
  },
  'request.branch-view': {
    doc: '브랜치 보기.',
  },
  'request.browser-capture': {
    doc: '브라우저 근거 캡처 읽기(TurnBrowser).',
  },
  'request.browser-origins': {
    doc: '다시 묻지 않는 위험 동작 한 줄 지우기.',
  },
  'request.browser-stop': {
    doc: '이 요청의 미리보기 브라우저 도구를 멈춘다.',
  },
  'request.budget-decide': {
    doc: '멈춘 예산을 늘리기·끝내기로 정하는 요청(사람 단추, 또는 AI 가 확인 카드 승인을 거쳐).',
    args: {
      size: '늘리기 폭(묶음 수 또는 제한 없음).',
    },
  },
  'request.check-limits': {
    doc: 'account가 있으면 그 추가 계정의 한도를 읽는다.',
  },
  'request.check-local-providers': {
    doc: '로컬 모델 공급처를 다시 확인한다(모델 목록·context).',
  },
  'request.cli-overview': {
    doc: '백엔드 읽기 요청 cli-overview 의 입력(src/backend/requests/cli.ts).',
  },
  'request.command-allow-remove': {
    doc: '이 대화에서 계속 허용한 명령 하나를 목록에서 뺀다.',
    args: {
      allowId: '뺄 항목의 id',
    },
  },
  'request.command-allows-list': {
    doc: '이 대화에서 계속 허용한 명령 목록을 읽는다(한 번에 20개, 명령은 글자 그대로 주고, 결과에 nextOffset 이 있으면 offset 으로 넘겨 이어 읽는다).',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'request.compact': {
    doc: '입력칸 "/compact".',
  },
  'request.continue-with-account': {
    doc: '한도 결과 카드의 "다른 계정으로 이어 가기".',
  },
  'request.copy-change': {
    doc: '격리 복사본 반영(expect 는 미리보기의 version)·정리(잃을 것이 있으면 discard 가 true 일 때만).',
  },
  'request.copy-view': {
    doc: '격리 복사본 반영·정리 미리보기.',
  },
  'request.create-project-filter': {
    args: {
      'rule.groupIds': '그룹 번호 또는 PROJECT_GROUP_NONE.',
    },
  },
  'request.create-session': {
    args: {
      account: '추가 계정 번호.',
      speed: '새 대화 칸에서 고른 속도 등급 id.',
      place: '작업 위치: 앱 작업 루트에서 연 대화를 대화 폴더로 돌릴지(\'chat-folder\', 없으면 기본) 루트 그대로(\'here\') 둘지.',
      web: '새 대화 칸에서 미리 고른 웹 검색 설정.',
      memoryOff: '새 대화 칸에서 미리 고른 기억 끔.',
      temporary: '임시 대화로 만든다.',
      noFolder: '작업 폴더 없이(엔진은 빈 중립 폴더에서 돈다) 만든다.',
      projectId: '이 프로젝트의 새 대화로 만든다.',
      isolation: '첫 실행 요청을 보낼 때 projectPath 의 저장소에서 새 작업트리를 만든다.',
      parentSessionId: '부모 대화 번호.',
      autoCompactTokens: '이 대화의 자동 압축 기준: 50000~2000000 사이 정수는 그 토큰 수, null 은 엔진 기본, 생략하면 프로젝트·전역을 따른다(부모 대화 값은 물려받지 않음).',
    },
  },
  'request.create-session-folder': {
    doc: 'place가 \'new\'면 새 폴더 위치 아래 새 실제 폴더를 만들어 잇고, {path, trust}면 고른 기존 폴더를 잇는다.',
  },
  'request.delegation-change': {
    doc: '쓰기 위임 적용(version 필수)·적용 되돌리기·모두 버리기.',
  },
  'request.delegation-release': {
    doc: '결과 불명 위임을 사용자가 직접 끝난 것을 확인했다고 알린다.',
  },
  'request.delegation-retry': {
    doc: '끝난(중단·실패·시간 초과) 위임을 같은 지시로 새 위임으로 다시 맡긴다.',
  },
  'request.delegation-steer-text': {
    doc: '추가 지시 하나로 실제 보낸 위임 결과 글을 앱이 다시 조립해 돌려준다(화면 "넘긴 내용 보기"와 AI 읽기 공용, 응답 { text, blocks, missing? }).',
  },
  'request.delegation-view': {
    doc: '쓰기 위임 후보 적용 미리보기(보기 요청).',
  },
  'request.create-tag': {
    args: {
      sessionId: '만든 태그를 붙일 대화. 생략하면 태그만 만든다',
    },
  },
  'request.delete-session': {
    doc: '대화를 휴지통으로 옮긴다.',
  },
  'request.discard-prepared': {
    doc: '아직 접수되지 않은(보기 상태 waiting) prepared 접수를 버린다.',
  },
  'request.dismiss-prepared': {
    doc: '목록에서만 치운다(실행 상태는 그대로, dismissedAt 만).',
  },
  'request.engine-auto-update-state': {
    doc: '엔진 자동 업데이트 설정과 엔진별 대기·진행·결과, 설치 판·최신 판을 짧게 읽습니다.',
  },
  'request.engine-import-list': {
    doc: 'engine-import-list 요청',
  },
  'request.engine-import-open': {
    doc: 'engine-import-open 요청',
  },
  'request.engine-import-sources': {
    doc: 'engine-import-sources 입력',
  },
  'request.engine-install': {
    doc: '공식 설치기를 시작한다.',
  },
  'request.engine-login': {
    doc: '앱 전용 폴더 로그인.',
  },
  'request.engine-login-remove': {
    doc: '엔진 로그인을 Lair 에서 제거한다.',
  },
  'request.engine-login-restore': {
    doc: '제거한 엔진 로그인을 다시 등록한다.',
  },
  'request.engine-path': {
    doc: '엔진 실행 파일 직접 지정.',
  },
  'request.engine-update': {
    doc: '찾은 설치본을 그 공식 방법으로 올린다.',
  },
  'request.engine-update-all': {
    doc: '앱에서 업데이트할 수 있는 새 버전이 확인된 엔진을 한 번에 하나씩 차례로 올린다.',
  },
  'request.engine-update-all-cancel': {
    doc: '엔진 모두 업데이트의 남은 차례를 취소하고, 진행 중인 것은 낱개 취소 규칙을 따른다(파일을 바꾸는 중이면 끝나기를 기다린다).',
  },
  'request.file-favorite-seen': {
    doc: '원문을 직접 연 사용자의 비교 기준을 갱신한다.',
  },
  'request.file-favorites': {
    doc: '이 대화와 공유 프로젝트의 파일 즐겨찾기를 읽는다.',
  },
  'request.reply-paths-check': {
    doc: '답에 적힌 경로 가운데 눌러서 열리는 것을 확인한다.',
  },
  'request.first-run': {
    doc: 'engine: 1단계에서 고른 엔진.',
  },
  'request.folder-status': {
    doc: '폴더 하나의 지금 상태를 읽는다.',
  },
  'request.import-summary-preview': {
    doc: 'import-summary-preview: 가져온 터미널 기록을 요약해 지금 보낼 대상으로 넘길 때 누가 요약하고 어디로 가는지, 요청 수·글자 수와 지금 상태를 돌려준다(읽기만).',
  },
  'request.import-summary-start': {
    doc: 'import-summary-start: 가져온 터미널 기록을 요약하는 모델 호출을 시작한다(돈을 쓰고, 받는 엔진이 요약하면 글이 그 제공자로 간다).',
    args: {
      to: '사람이 본 preview 의 보낼 대상(to·toAccount)과 요약하는 곳(preview 의 by·byAccount 를 summarizer·summarizerAccount 로).',
    },
  },
  'request.inspect-imported-folders': {
    doc: '옛 Lair에서 가져온 대화의 사이드바 폴더별 프로젝트 경로 맞추기.',
  },
  'request.lair-custom-skills-list': {
    doc: 'Lair 에 직접 추가한 스킬.',
  },
  'request.list-chat-folder-projects': {
    doc: '켤 때 묻는 창의 후보 계산(읽기 전용, 데스크톱 창만.',
  },
  'request.list-prepared': {
    doc: '인증된 세션의 prepared 접수 목록.',
  },
  'request.list-prepared-all': {
    doc: '이 호스트의 치우지 않은 prepared 접수를 대화 구분 없이 한 번에(보기).',
  },
  'request.local-handoff-draft': {
    doc: '로컬 모델 입력 context 초과로 끝난 요청(turnId)을 새 로컬 대화에서 고쳐 보낼 초안을 만든다.',
  },
  'request.local-model-connect': {
    doc: '이 컴퓨터(또는 원격 제어 때 실행하는 컴퓨터)의 로컬 모델 서버(Ollama 등)에 든 모델을 Claude·Codex·Grok 연결 계정으로 등록하고 그 대화의 메인으로 정한다.',
  },
  'request.local-model-scan': {
    doc: '이 컴퓨터(또는 원격 제어 때 실행하는 컴퓨터)에서 켜진 로컬 모델 서버를 찾아 서버별 모델 이름을 읽기만 한다.',
  },
  'request.local-server-run': {
    doc: '앱이 직접 다루는 로컬 모델을 바꾼다. install 은 모델(수 GB)을 뒤에서 받고, start 는 받은 모델을 켜서 Codex 로컬 계정으로 등록하고, stop 은 하던 일을 취소하거나 서버를 끄고, remove 는 받은 파일을 지우고, add 는 Hugging Face 의 GGUF 파일이나 이 컴퓨터의 .gguf 파일(path)을 모델로 등록한다.',
  },
  'request.local-server-find': {
    doc: '추가할 모델을 huggingface.co 에서 찾는다. 검색어·저장소 이름이 그곳으로 나간다. query 는 저장소를, repository 는 그 저장소의 GGUF 파일을 돌려준다.',
  },
  'request.local-server-state': {
    doc: '이 컴퓨터에서 돌릴 수 있는 모델, 받은 모델, 받는 중·켜는 중인 모델, 켜진 모델을 읽는다.',
  },
  'request.local-model-unload': {
    doc: '로컬 모델 서버(지금은 Ollama)의 메모리에 올라간 모델 하나를 내린다(keep_alive 0).',
  },
  'request.mcp-login': {
    doc: '원격 MCP OAuth.',
  },
  'request.mcp-login-finish': {
    doc: '원격 기기가 인가 뒤 브라우저가 돌아간 주소(127.0.0.1:포트/oauth/callback?...) 전체를 붙여 넣어 진행 중 로그인을 마친다.',
  },
  'request.mcp-oauth-port': {
    doc: '리다이렉트 포트를 정하거나(없으면) 바꾼다(change).',
  },
  'request.mcp-save': {
    args: {
      'server.auth': '없으면(undefined) 기존 값 유지, null 이면 OAuth 끔.',
      'server.auth.clientId': '사용자가 만든 클라이언트 ID(구글·슬랙처럼 자동 등록이 없는 서비스).',
      'server.auth.scopes': '처음 요청할 scope(서버가 401·메타데이터로 알리면 그쪽이 먼저다).',
      'server.auth.redirectHost': '리다이렉트 주소의 호스트.',
      'server.auth.authServer': '보호 자원 메타데이터가 없을 때 쓸 인가 서버 issuer(프리셋만).',
      'server.confirmWrites': '없으면 기존 값 유지.',
    },
  },
  'request.migrate-archive-conversations': {
    doc: 'migrate-archive-conversations: 보관함 대화 목록(제목·수정 시각·메시지 수, 읽기만).',
  },
  'request.migrate-archive-delete': {
    doc: 'migrate-archive-delete: 넣은 파일 하나를 보관함에서 지운다.',
  },
  'request.migrate-archive-import': {
    doc: 'migrate-archive-import: 이 컴퓨터의 파일(.md·.markdown·.txt·.zip, 절대 경로 1~1,000개)을 보관함에 넣는다.',
  },
  'request.migrate-archive-read': {
    doc: 'migrate-archive-read: 보관 대화 하나의 글을 쪽 단위로 읽는다(읽기만, 저장하지 않음).',
  },
  'request.migrate-archive-resume': {
    doc: 'migrate-archive-resume: 넣다가 멈춘 파일(상태 importing, 도는 일 없음)을 원본 위치에서 처음부터 다시 읽어 이어서 넣는다(이미 넣은 대화는 건너뜀).',
  },
  'request.migrate-archive-sources': {
    doc: 'migrate-archive-sources: 보관함에 넣은 파일 목록과 지금 도는 넣기·지우기 진행(읽기만).',
  },
  'request.migrate-archive-stop': {
    doc: 'migrate-archive-stop: 도는 넣기·이어서 넣기·지우기를 멈춘다.',
  },
  'request.migrate-first-work': {
    doc: 'migrate-first-work: 처음 설정에서 훑기 줄 하나의 폴더를 앱 작업 폴더로 믿고 그 줄을 옮기기로 시작한다.',
  },
  'request.migrate-history': {
    doc: 'migrate-history: 지난 옮겨 오기 기록을 최근 순으로 offset 부터 돌려준다.',
  },
  'request.migrate-mcp-import': {
    doc: 'migrate-mcp-import: 후보 키로 고른 MCP 서버를 Lair 목록에 넣는다.',
  },
  'request.migrate-mcp-scan': {
    doc: 'migrate-mcp-scan: 훑기의 폴더 줄 하나에서 Lair 로 가져올 수 있는 MCP 서버 후보를 다른 도구 설정에서 찾아 돌려준다.',
  },
  'request.migrate-memory-apply': {
    doc: 'migrate-memory-apply: 고른 후보(items, 최대 60)를 다시 읽어 키로 찾아 기억에 더하고 원장에 남긴다.',
  },
  'request.migrate-memory-paste': {
    doc: 'migrate-memory-paste: 다른 앱(ChatGPT·Claude·Gemini 등)에서 복사해 온 기억 글을 항목으로 나눠 후보로 돌려준다(읽기만, 모델을 부르지 않고 저장하지 않음, 글자 256 KiB까지).',
  },
  'request.migrate-memory-scan': {
    doc: 'migrate-memory-scan: 훑기의 폴더 줄 하나에서 다른 도구의 기억 파일(Claude Code·Codex·Qwen·Gemini·Grok)을 읽어 기억으로 옮길 후보를 돌려준다(읽기만, 저장하지 않음, 파일을 바꾸지 않음).',
  },
  'request.migrate-rules-apply': {
    doc: 'migrate-rules-apply: 고른 후보(keys, 최대 60)를 다시 훑어 키로 찾아 쓰고 원장에 남긴다.',
  },
  'request.migrate-rules-preview': {
    doc: 'migrate-rules-preview: 후보 하나(key)가 쓸 파일의 전·후 글을 돌려준다.',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'request.migrate-rules-scan': {
    doc: 'migrate-rules-scan: 훑기의 폴더 줄 하나에서 다른 도구 규칙·이 폴더 엔진이 못 읽는 규칙·내 규칙의 기억 후보를 찾아 돌려준다.',
  },
  'request.migrate-run-cancel': {
    doc: 'migrate-run-cancel: 도는 옮기기 실행을 멈춘다.',
  },
  'request.migrate-run-read': {
    doc: 'migrate-run-read: 옮기기 실행 하나의 진행·결과를 원장에서 읽는다.',
  },
  'request.migrate-scan-cancel': {
    doc: 'migrate-scan-cancel: 훑기를 취소하고 취소된 상태를 돌려준다.',
  },
  'request.migrate-scan-continue': {
    doc: 'migrate-scan-continue: 예산(파일 수·시간)을 넘겨 멈춘 훑기를 이어서 찾고 현재 상태를 돌려준다.',
  },
  'request.migrate-scan-main': {
    doc: 'migrate-scan-main: 훑기의 본 목록(접힌 \'그 밖의 기록\' 제외)을 최근 순으로 offset 부터 돌려준다.',
  },
  'request.migrate-scan-read': {
    doc: 'migrate-scan-read: 훑기 번호와 offset 으로 그 뒤에 더해지거나 바뀐 작업 폴더 줄(최대 200)과 nextOffset·진행 상태를 돌려준다.',
  },
  'request.migrate-scan-start': {
    doc: 'migrate-scan-start: 이 컴퓨터의 엔진 기록 훑기를 시작하고 훑기 번호와 현재 상태를 돌려준다.',
  },
  'request.migrate-suggest-add': {
    doc: 'migrate-suggest-add: 처음 설정 마지막 장면에서 사람이 고른 추천 폴더(최대 10개)를 믿고 프로젝트로 등록한다.',
  },
  'request.migrate-undo-preview': {
    doc: 'migrate-undo-preview: 옮기기 실행이 만든 프로젝트와 가져온 대화 중 지금 되돌릴 것과 건너뛸 것(까닭 포함)을 미리 판정해 offset 부터 돌려준다.',
  },
  'request.migrate-undo-run': {
    doc: 'migrate-undo-run: 옮기기 실행이 만든 대화와 프로젝트를 안전 판정을 통과한 것만 지운다.',
  },
  'request.migrate-work-checkup': {
    doc: 'migrate-work-checkup: 훑기의 폴더 줄 하나에 딸린 규칙 파일과 내 MCP 상태를 판정해 돌려준다.',
  },
  'request.migrate-work-rule': {
    doc: 'migrate-work-rule: 점검이 돌려준 규칙 파일 하나(key)의 본문을 offset 부터 조각으로 읽는다.',
  },
  'request.migrate-work-run': {
    doc: 'migrate-work-run: 고른 폴더를 프로젝트로 등록하고 대화를 갈라서 이어 연다(원래 대화는 그대로).',
  },
  'request.migrate-work-threads': {
    doc: 'migrate-work-threads: 훑기의 폴더 줄 하나에서 이어 갈 수 있는 대화 목록을 돌려준다.',
  },
  'request.move-session-folder': {
    doc: '대화 하나를 정리 폴더로 옮긴다(null이면 폴더 없음).',
  },
  'request.multi-send': {
    doc: '같은 글(과 스테이지 파일)을 대상 1~16개에 보낸다.',
  },
  'request.multi-stage-add': {
    doc: '이 컴퓨터가 아닌 표면(연결 창·웹)이 올린 파일을 스테이지에 더한다.',
  },
  'request.multi-stage-clear': {
    doc: '스테이지를 비운다.',
  },
  'request.multi-stage-remove': {
    doc: '스테이지에서 파일 하나를 뺀다.',
  },
  'request.new-chat-default-read': {
    doc: '지금 새 대화 기본값(엔진·모델·엔진별 모델·기본 계정·승인 방식·강도·속도)을 읽는다.',
  },
  'request.open-settings-assistant': {
    doc: 'AI와 설정하기 대화 열기.',
  },
  'request.prepare-send': {
    doc: '접수 전 준비.',
  },
  'request.quick-setup': {
    doc: '첫 실행 질문지.',
  },
  'request.recovery-now': {
    doc: '예약된 이어 가기를 지금 시작하거나 취소한다.',
  },
  'request.recovery-read': {
    doc: '설정 "멈췄을 때"의 지금 값을 읽는다(읽기만).',
  },
  'request.release-notes-seen': {
    doc: '바뀐 점 카드를 띄운 판을 기록한다(version 은 x.y.z 형식만, 데이터 폴더 범위).',
  },
  'request.relocate-session': {
    doc: '작업 폴더 문제로 잠긴 대화를 고른 폴더로 옮긴다.',
    args: {
      noFolder: '작업 폴더 없이(엔진은 빈 중립 폴더에서 돈다) 옮긴다.',
    },
  },
  'request.reorder-session-folders': {
    doc: '직접 만든 정리 폴더의 새 전체 순서.',
  },
  'request.repeat-turn': {
    doc: '완료된 답의 "다시 요청".',
  },
  'request.report-to-parent': {
    doc: '하위 대화의 지금 답(부른 요청)을 부모 대화에도 보고하겠다고 표시한다.',
  },
  'request.request-receipt': {
    doc: '인증된 세션의 접수 조회.',
  },
  'request.respond-approval': {
    doc: '승인·질문에 답하는 요청(AppRequest 의 \'respond-approval\' 멤버).',
    args: {
      allowFor: '명령 승인(repeat 표지가 있는 것)을 수락하면서 이 대화에서 계속 허용으로 고른다.',
      handoff: '브라우저 넘겨받기를 수락하면서 사람이 하지 않고 AI 가 이어서 하게 한다.',
      raiseToFull: '일반 명령·파일 변경 승인을 이번만 허용(accept)하면서 이 대화의 대화값(approvalOverride)을 전체 허용으로 저장하고 지금 도는 요청의 승인 방식도 전체 허용으로 올린다.',
    },
  },
  'request.restart-session': {
    doc: 'afterTurnId·askId는 확인창을 연 순간의 마지막 요청·권함 번호, sendNext는 권함의 next 를 새로 시작 뒤 바로 보내기.',
  },
  'request.restore-plan': {
    doc: '파일 되돌리기 계획.',
  },
  'request.restore-run': {
    doc: '파일 되돌리기 실행.',
  },
  'request.restore-trashed': {
    doc: '화면이 휴지통으로 옮긴 결과를 알린다.',
  },
  'request.restore-undo': {
    doc: '되돌리기 취소.',
  },
  'request.role-policy-read': {
    doc: '범위(global·project·session)별로 그 층에 저장된 역할 위임 정책을 읽는다.',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 글자 위치(UTF-16)',
    },
  },
  'request.schedule-action': {
    doc: '예약 조작.',
  },
  'request.schedule-finish': {
    doc: '예약이 만든 대화의 AI 가 끝 조건을 채웠다고 알려 예약을 끝낸다.',
  },
  'request.schedule-link': {
    doc: '예약의 연결만 바꾼다: same 은 그 대화에 이어서 실행, none 은 연결 없음(보관, 자동 실행 안 함), new 는 매번 새 대화.',
  },
  'request.schedule-list': {
    doc: '예약 목록 읽기(AI 앱 동작용).',
  },
  'request.schedule-local-log': {
    doc: '로컬 작업의 실행·공백 기록을 새것부터 읽는다.',
  },
  'request.schedule-precheck-get': {
    doc: '예약 사전 검사 명령 원문.',
  },
  'request.schedule-save': {
    doc: '예약 만들기(id 없음)·고치기.',
    args: {
      'schedule.local': '있으면 AI 없이 명령만 도는 로컬 작업이다.',
      'schedule.account': 'auto는 자동 선택이다.',
      'schedule.startFallback': '자동 계정일 때 시작 넘기기.',
      'schedule.chat': '실행할 대화: new 매번 새 대화, same 은 sessionId 대화에 이어서(빼면 다음에 새 대화), none 연결 없음, 고칠 때 빼면…',
      'schedule.stop': '끝 조건.',
      'schedule.engineAny': '모델 크기로 대상을 고른다.',
      'schedule.repeat.branch': 'PR 두 가지: 기준 브랜치(비면 모두)',
      'schedule.repeat.labels': 'issue-labeled: 이 가운데 하나가 붙으면(1개 이상 필수)',
      'schedule.repeat.authors': '일으킨 사람 로그인(PR 은 작성자, 라벨은 붙인 사람).',
      'schedule.repeat.drafts': 'pr-opened: 초안도',
      'schedule.repeat.anyone': '권한 확인 없이 누구나(공개 저장소에서 위험)',
      'schedule.isolation': '실행마다 새 작업트리(Git) 또는 격리 복사본(Git 아님)',
      'schedule.precheck': '사전 검사.',
      'schedule.precheckClear': '고치기 저장에서 저장된 사전 검사를 지운다(입력의 precheck: null 과 같다).',
      'schedule.script': '있으면 주기마다 AI 없이 작업 스크립트를 돌리는 작업이다(명령은 task-action-set).',
      'schedule.notifyParent': 'chat 이 \'same\' 일 때만 뜻이 있다.',
      'schedule.engine': 'AI 예약은 engineAny를 쓸 때도 기존 형식 호환용으로 engine을 보낸다.',
      'schedule.model': '생략하면 엔진의 기본 모델을 쓴다.',
      command: '스크립트 작업에서만 받는 실행 명령 한 줄로 일정과 함께 저장하며, 생략하면 저장된 명령을 그대로 둔다.',
      taskForm: '작업 칸을 아는 최신 작업 화면에서 온 저장이라는 표시다.',
    },
  },
  'request.secret-store': {
    doc: '원격 비밀 넣기.',
  },
  'request.send': {
    args: {
      requestTitle: '다른 대화에서 AI가 보낼 때 카드에 보일 한 줄 제목.',
    },
  },
  'request.send-cancel': {
    doc: '대화의 마지막 사용자 글을 취소한다.',
  },
  'request.session-children': {
    doc: '이 대화의 직계 하위 대화 목록(보기 요청).',
  },
  'request.session-detach-parent': {
    doc: '하위 대화를 부모에서 뗀다.',
  },
  'request.session-images': {
    doc: '크게 보기용 이미지 목록.',
  },
  'request.session-set-parent': {
    doc: '이미 있는 대화(sessionId)를 다른 대화(parentSessionId) 밑 하위 대화로 붙이거나 부모를 바꾼다.',
  },
  'request.set-answer-language': {
    doc: '설정 「일반」의 답 언어.',
  },
  'request.set-app-actions': {
    doc: 'AI 가 앱 기능을 도구로 쓰게 할지 켜고 끈다.',
  },
  'request.set-computer-use': {
    doc: '엔진 하나의 컴퓨터 조작 방식을 고른다.',
    args: {
      engine: '바꿀 엔진(claude·codex·agy·grok)',
      choice: 'lair 는 Lair 의 computer 도구(macOS·Windows·Linux(X11) 데스크톱 앱에서만, 그 밖에는 engine 으로 동작), engine 은 엔진 자체 동작 그대로, off 는 컴퓨터 조작 안 함',
    },
  },
  'request.set-approval-consent': {
    doc: '전체 허용 최초 동의를 기록한다.',
  },
  'request.set-auto-compact-override': {
    doc: '프로젝트 하나 또는 대화 하나의 자동 압축 기준을 덮어쓴다.',
  },
  'request.set-claude-user-mcp': {
    doc: '설정 「진행 줄 안내 넣기」.',
  },
  'request.set-codex-user-mcp': {
    doc: 'MCP 연결 목록.',
  },
  'request.set-default-account': {
    doc: '새 대화 기본 계정만 바꾼다.',
  },
  'request.set-delegation': {
    doc: '위임 켜기·끄기와 대상 엔진·모델.',
  },
  'request.set-engine-auto-update': {
    doc: '엔진 자동 업데이트 설정을 바꿉니다.',
  },
  'request.set-engine-enabled': {
    doc: '엔진을 켜거나 끕니다.',
  },
  'request.set-file-favorite': {
    doc: '이 대화(session) 또는 같은 프로젝트의 모든 대화(project)에 파일을 넣거나 뺀다.',
  },
  'request.set-folder-root': {
    doc: '새 폴더 위치.',
  },
  'request.set-local-providers': {
    doc: '로컬 모델 공급처 목록 저장.',
  },
  'request.set-new-chat-default': {
    doc: 'account가 null이면 그 엔진의 새 대화 기본을 기본 계정으로, 없으면 그대로 둔다.',
    args: {
      speed: '새 대화 기본 속도 등급 id; null 이면 엔진 기본, 생략하면 그대로.',
      scheduleDefault: '이 칸을 주면 예약 기본만 바꾼다.',
    },
  },
  'request.set-output-folder': {
    doc: '설정 "AI가 새로 시작하고 이어 가기".',
  },
  'request.set-recovery': {
    doc: '설정 "멈췄을 때"를 저장한다.',
    args: {
      'recovery.startFallback': '시작 계정이 모두 한도일 때 순서의 다른 엔진으로 시작을 넘긴다.',
      'recovery.chatAccountSwitch': '대화·위임의 사용 한도 도달 시 같은 엔진의 다른 계정으로 자동 전환할지(기본 끔).',
      'recovery.autoResume': '서버 끊김 뒤 자동으로 이어 가기를 켜고 끈다.',
      'recovery.onLimit': '사용 한도에 닿았을 때: stop 멈춤, wait 풀리면 이어 가기, fallback 정한 순서로 넘기기.',
      'recovery.overloadFallback': '과부하일 때 이 요청만 순서의 첫 쓸 수 있는 모델로 넘길지.',
      'recovery.order': '넘길 순서를 통째로 바꾼다(최대 3줄).',
      'recovery.orderAdd': '넘길 순서 뒤에 줄을 더한다(합쳐 최대 3줄).',
      'recovery.orderRemove': '엔진·모델이 같은 첫 줄을 지운다.',
    },
  },
  'request.set-release-notes-after-update': {
    doc: '업데이트 뒤 바뀐 점 카드를 보일지 켜고 끈다(기본 켬, 앱 설정).',
  },
  'request.set-request-budget': {
    doc: '설정의 기본 예산(1묶음) 바꾸기.',
  },
  'request.set-role-policy': {
    doc: '역할별 위임 정책 저장.',
    args: {
      'policy.preset': '마지막으로 채운 프리셋(표시만).',
      'policy.roles.research.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.research.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.research.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.design.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.design.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.design.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.implement.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.implement.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.implement.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.verify.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.verify.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.verify.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.review.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.review.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.review.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.chores.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.chores.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.chores.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.debate.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.debate.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.debate.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.docs.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.docs.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.docs.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.roles.translate.targets': '넘김 차례의 대상 목록; 한 줄은 {engine, model, effort?, account?, speed?}',
      'policy.roles.translate.byMainEngine': '메인 엔진별 대상 목록은 같은 층의 targets보다 우선하며 null은 자동 선택입니다.',
      'policy.roles.translate.first': '옛 저장 형식(1순위·2순위 칸).',
      'policy.rules': '저장 요청에서 startFallback에 null을 보내면 이 층의 값을 지운다.',
      'policy.rules.notes': '사용자 규칙 문장.',
      'policy.rules.frequency': '위임 빈도.',
      'policy.rules.reviewRounds': '묶음당 감사 횟수.',
      'policy.rules.allowWrite': '쓰기 위임 허용.',
      'policy.rules.mainApplies': '옛 정책과 폰의 호환 칸.',
      'policy.rules.allowedTargets': '위임으로 고를 수 있는 대상.',
      'policy.rules.delegationAccounts': '엔진별 대표 위임 계정.',
      expectedRevision: '편집기가 초안을 읽을 때의 판.',
    },
  },
  'request.set-save-locations': {
    doc: '설정 \'결과 폴더 위치\'와 \'새 작업트리 위치\'.',
  },
  'request.set-session-approval': {
    doc: '이 대화의 승인 방식을 정하거나(ask·workspace·full) 지운다(null 이면 앱 설정을 따른다). 전체 허용으로 올릴 수 있는 호출은 늘 확인 카드가 뜬다.',
    args: {
      approval: '정할 승인 방식; null 이면 대화값을 지우고 앱 설정을 따른다',
    },
  },
  'request.set-session-effort': {
    doc: '다음 요청부터 적용한다.',
  },
  'request.set-session-folder-path': {
    doc: '폴더의 실제 폴더를 새로 만들거나 고른 기존 폴더로 바꾼다.',
  },
  'request.set-session-mcp': {
    doc: '이 대화에서 앱 MCP 서버 하나를 끄거나 켠다.',
  },
  'request.set-session-memory': {
    doc: '이 대화의 기억을 끄거나 켠다.',
  },
  'request.set-session-model': {
    doc: '만든 대화의 엔진·모델·계정을 바꾼다.',
  },
  'request.set-session-project': {
    doc: '프로젝트 소속만 바꾸거나(null이면 지운다) 정리 폴더·작업 경로는 그대로 둔다.',
  },
  'request.set-session-sources': {
    doc: '이 대화에서 프로젝트 자료를 넣지 않는다(off=true) 또는 다시 넣는다.',
  },
  'request.set-session-speed': {
    doc: '다음 요청부터 적용한다.',
  },
  'request.set-session-web': {
    doc: '이 대화의 웹 검색 정책을 바꾼다(null 이면 기본: 켬·범위 없음).',
  },
  'request.set-sub-session-running': {
    doc: '설정 "동시에 도는 하위 대화" 수(같은 부모 기준). limit 은 1 이상의 정수이거나 제한 없음 "unlimited".',
  },
  'screen.read-aloud-settings': {
    doc: '이 기기의 읽어주기 설정(컴퓨터 목소리, 속도, 더 좋은 목소리의 화자·말투)을 저장한다.',
    args: {
      speaker: '더 좋은 읽는 목소리의 화자. sohee(여성·한국어), vivian·serena(여성·중국어), uncle_fu·dylan·eric(남성·중국어), ryan·aiden(남성·영어), ono_anna(여성·일본어)',
      style: '더 좋은 읽는 목소리의 말투. friend 는 친구처럼, bright 는 밝게, calm 은 차분하게, clear 는 또박또박',
    },
  },
  'screen.speech-server-check': {
    doc: '주소에 시험 소리·글을 한 번 보내 연결만 확인하고 저장하지 않는다. 저장한 API 키는 입력했던 서버에만 보내며, 키는 사용자가 설정에서 직접 넣는다.',
    args: {
      target: 'stt 는 받아쓰기, tts 는 읽어주기',
      url: 'OpenAI 방식 음성 API 주소(경로가 없으면 /v1)',
      model: '서버의 모델 이름. 같은 서버면 생략 시 저장한 값',
      voice: 'tts 의 목소리 이름. 같은 서버면 생략 시 저장한 값',
    },
  },
  'screen.speech-server-use': {
    doc: '연결을 확인한 뒤 이 창의 컴퓨터에서 그 서버를 쓴다. stt 는 녹음이, tts 는 답 글이 그 주소로 간다. 다른 서버 주소로 바꾸면 저장한 API 키가 지워지고 사용자만 다시 넣을 수 있다. 그만 쓰려면 읽어주기는 screen.read-voice-use, 받아쓰기는 screen.dictation-server-stop.',
    args: {
      target: 'stt 는 받아쓰기, tts 는 읽어주기',
      url: 'OpenAI 방식 음성 API 주소(경로가 없으면 /v1)',
      model: '서버의 모델 이름. 같은 서버면 생략 시 저장한 값',
      voice: 'tts 의 목소리 이름. 같은 서버면 생략 시 저장한 값',
    },
  },
  'screen.live-voice-use': {
    doc: '이 기기의 음성 대화에서 유료 실시간 음성을 켠다. 저장한 키로 요금이 든다. on 이 false 면 방식은 두고 회사만 고른다. 키가 없으면 사용자가 설정에서 넣어야 한다. 끄기는 screen.voice-chat-settings 의 mode basic.',
    args: {
      provider: 'openai·gemini·xai. 생략하면 지금 고른 회사',
      on: 'false 면 켜지 않고 회사만 고른다. 생략하면 켠다',
    },
  },
  'screen.voice-chat-start': {
    doc: '이 대화에서 음성 대화를 시작하거나 음소거를 푼다. 마이크가 켜지고 실시간 음성을 골랐으면 요금이 드는 연결이 열린다. 입력창이 비어 있어야 한다.',
  },
  'screen.dictation-record': {
    doc: 'start 는 이 대화 입력창의 받아쓰기를 시작하고, stop·cancel 은 지금 녹음 중인 받아쓰기에 듣는다. 글은 옮겨 적은 뒤 입력창에 들어가고 보내지 않는다.',
    args: {
      action: '녹음 시작은 start, 글로 옮기며 끝내기는 stop, 버리기는 cancel',
    },
  },
  'screen.read-voice-download': {
    doc: '더 좋은 읽는 목소리(수 GB)를 내려받거나 이어 받는다. 상태는 screen.voice-state 의 best.',
  },
  'screen.set-conv-color-display': {
    doc: '이 화면의 대화 색을 제목 줄(header)이나 배경(background)에 표시합니다. 배경색 강도는 mild, medium, strong 중에서 고릅니다.',
  },
  'request.set-view-options': {
    doc: '문서 변경 표시, 답 아래 토큰 사용량 표시(tokenUsage), 빈 칸이 없을 때 대화를 여는 방식을 바꾼다.',
  },
  'request.settings-apply-from': {
    doc: '다른 컴퓨터의 설정 값을 이 컴퓨터에 맞춘다.',
    args: {
      keys: '맞출 설정 키들',
    },
  },
  'request.settings-compare': {
    doc: '다른 컴퓨터와 공개 설정을 비교한다(읽기).',
    args: {
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'request.settings-proposal': {
    doc: '설정 제안 카드 동작.',
  },
  'request.settings-read': {
    doc: '공개 설정을 읽는다.',
  },
  'request.settings-topic-start': {
    doc: '\'AI와 설정하기\' 주제 알약으로 시작한다.',
  },
  'request.settings-topics-close': {
    doc: '설정 끝내기: 끝 묶음을 닫는다.',
  },
  'request.settings-write': {
    doc: '고른 키의 값을 한 번에 저장한다.',
  },
  'request.skill-translate-plan': {
    doc: '스킬 설명 번역.',
  },
  'request.skills-list': {
    doc: '스킬.',
  },
  'request.snapshot': {
    doc: 'turnLimit: 보여 줄 대화에서 실을 최근 요청 수.',
    args: {
      'known.turns': '칸 대화의 요청 지문 표.',
      'known.records': '칸 대화의 위임·압축 기록 지문 표.',
      'known.sessions': '대화 목록 항목의 지문 배열.',
      'known.sessionOrder': '대화 번호 순서의 지문.',
      'known.fields': 'SNAPSHOT_DIFF_FIELDS 칸의 지문.',
    },
  },
  'request.source-change': {
    doc: '프로젝트 자료 변경(원격은 프로젝트 폴더 안 경로의 추가·빼기·다시 읽기만).',
  },
  'request.source-view': {
    doc: '임시 대화 끝내기: 새 접수 막기, 승인·질문 취소, 실행·첨부 준비 확인, 임시 보관소 폴더 지우기, 대화·장부 버리기.',
  },
  'request.system-resources': {
    doc: '이 컴퓨터(원격 제어 때는 실행하는 컴퓨터)의 CPU·메모리·GPU·디스크를 읽기만 한다.',
  },
  'request.system-resources-cleanup': {
    doc: '끝난 대화·위임에 남은 프로세스(system-resources 의 leftovers)를 끝낸다.',
  },
  'request.task-action-get': {
    doc: '스크립트 작업의 설정(스크립트 명령·제한)을 읽는다.',
  },
  'request.task-action-set': {
    doc: '스크립트 작업의 설정을 바꾼다.',
  },
  'request.task-dry-run': {
    doc: '시험 실행: 작업의 셸 스크립트를 이 컴퓨터에서 뒤에서 실행하고 runId 와 status accepted 를 바로 돌려준다.',
  },
  'request.task-dry-run-get': {
    doc: '시험 실행의 진행·결과(결과·단계)·실패를 읽고, 결과가 길면 report 를 글(text)로 나눠 주므로 nextOffset 을 offset 에 넣어 이어 읽는다.',
    args: {
      runId: 'task-dry-run 결과의 runId',
      offset: '앞 결과의 nextOffset 을 넣으면 시험 결과 글의 뒤를 읽는다(생략하면 처음부터)',
    },
  },
  'request.task-export': {
    doc: '스크립트 작업들(ids)을 다른 컴퓨터로 옮길 묶음으로 내보내며, 로그인 정보·웹훅 비밀값·대화 번호·이 컴퓨터 경로는 빼고 연결 명령·행동 명령 글은 쓴 그대로 실린다.',
  },
  'request.task-handoff-show': {
    doc: '사람 대기 중인 작업의 탭을 이 컴퓨터 화면에 보여 준다.',
  },
  'request.task-import': {
    doc: 'task-export 묶음(bundle)을 멈춘 작업으로 가져와 묶음 안 작업 참조를 새 번호로 바꾸고, 비운 칸은 needs 로 알린다.',
    args: {
      'bundle.tasks.definition.engineAny': '모델 크기로 대상을 고른다.',
      'bundle.tasks.definition.startFallback': '자동 계정일 때 시작 넘기기.',
      'bundle.tasks.definition.account': 'auto는 자동 선택이다.',
      'bundle.tasks.definition.isolation': '실행마다 새 작업트리(Git) 또는 격리 복사본(Git 아님)',
      'bundle.tasks.definition.precheck': '사전 검사.',
      'bundle.tasks.definition.precheckClear': '고치기 저장에서 저장된 사전 검사를 지운다(입력의 precheck: null 과 같다).',
      'bundle.tasks.definition.local': '있으면 AI 없이 명령만 도는 로컬 작업이다.',
      'bundle.tasks.definition.script': '있으면 주기마다 AI 없이 작업 스크립트를 돌리는 작업이다(명령은 task-action-set).',
      'bundle.tasks.definition.stop': '끝 조건.',
      'bundle.tasks.definition.chat': '실행할 대화: new 매번 새 대화, same 은 sessionId 대화에 이어서(빼면 다음에 새 대화), none 연결 없음, 고칠 때 빼면…',
      'bundle.tasks.definition.notifyParent': 'chat 이 \'same\' 일 때만 뜻이 있다.',
    },
  },
  'request.task-resume': {
    doc: '사람 대기를 끝내고 같은 사건으로 스크립트를 다시 실행한다.',
  },
  'request.task-run-retry': {
    doc: '지정한 사건(생략하면 선두 미종료 사건, 없으면 마지막 사건)을 지금 다시 실행하고 다시 돈 사건 번호(eventId)를 돌려준다.',
    args: {
      eventId: '다시 돌릴 이 작업의 사건 번호.',
    },
  },
  'request.task-shot-get': {
    doc: '실행 기록 절차의 사진 한 장을 그림 주소(data URL)로 읽는다.',
  },
  'request.task-state-detail-get': {
    doc: '마지막 사건(메모 포함)과 진행 메모를 읽는다.',
  },
  'request.task-state-get': {
    doc: '마지막 사건 요약·실행과 사람 대기·오늘 AI 호출 수·진행 상태를 읽는다.',
  },
  'request.task-wait-answer': {
    doc: '사람 대기 중인 사건(eventId)에 스크립트가 물은 칸의 값(values, 이름→글)을 넣고 같은 사건을 한 번 다시 실행한다.',
  },
  'request.task-webhook-info': {
    doc: '웹훅으로 깨우는 스크립트 작업의 받는 주소(127.0.0.1, 비밀값 포함)와 중복 키 머리 이름을 읽는다.',
    args: {
      id: '작업 번호(작업 이름이 아니고, 이름만 알면 history.list-schedules 의 query 에 이름을 넣어 번호를 찾는다)',
    },
  },
  'request.terminal-signal': {
    doc: 'Codex 터미널의 화면 신호: 입력(Enter), 턴 끝·승인 요청(OSC 9).',
  },
  'request.transfer-apply': {
    doc: '미리보기에서 고른 대로 넣는다.',
  },
  'request.transfer-boards': {
    doc: '미리보기한 보드 꾸러미를 받는 쪽에 넣는다.',
    args: {
      choices: '항목별 고르기',
      boardTarget: '받는 쪽 보드 번호 또는 \'new\'',
    },
  },
  'request.transfer-boards-inspect': {
    doc: '캡처보드 하나(cardIds 를 주면 그 카드만)를 보내거나 가져오기 전에 미리보기를 만든다.',
    args: {
      cardIds: '고른 카드 번호들.',
    },
  },
  'request.transfer-cancel': {
    doc: '이 대화가 그 컴퓨터와 하던 넣기 전 복사(꾸러미 만들기·보내기 중이거나 미리보기만 한 것)를 취소하고 양쪽 임시 꾸러미를 지운다.',
    args: {
      packageId: '취소할 복사의 packageId; 생략하면 이 대화가 그 컴퓨터와 하던 넣기 전 복사 전부',
    },
  },
  'request.transfer-candidates': {
    doc: '다른 컴퓨터에서 가져올(import) 복사 후보를 읽는다(메모·캡처보드·분할 칸 세트·MCP 서버·폴더(등록 프로젝트 경로)·스킬 폴더); 결과의 id·path 를 그 종류의 inspect 에 넣고, 대화는 bridge.searchSessions 에 computer 를 넣어 찾는다.',
    args: {
      itemKind: '후보 종류: notes 메모, boards 캡처보드, pane-sets 분할 칸 세트, mcp MCP 서버, folder 등록 프로젝트 폴더, skills 스킬 폴더, themes 테마',
      query: '이름·경로에 든 글(대소문자 무시 부분 일치)',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'request.transfer-discard': {
    doc: '만든 꾸러미나 받은 꾸러미를 지운다(취소·실패).',
  },
  'request.transfer-export': {
    doc: '고른 범위로 꾸러미를 만든다(<앱 데이터>/transfer/out/<packageId>).',
  },
  'request.transfer-export-cancel': {
    doc: '폴더 꾸러미를 만드는 중이면 멈추고 쓰던 파일을 지운다(취소).',
  },
  'request.transfer-folder': {
    doc: '미리보기한 폴더 꾸러미를 받는 쪽에 넣는다.',
    args: {
      target: '미리보기 결과의 target 을 그대로 넣는다; 확인 카드에 보이는 받는 위치',
      expectedRevision: '미리보기 결과의 previewRevision 을 그대로 넣는다; 미리보기 판',
      choices: '파일별 고르기(key 는 미리보기 key, choice 는 create·copy·skip·overwrite)',
    },
  },
  'request.transfer-folder-inspect': {
    doc: '폴더를 다른 컴퓨터로 보내거나(send) 다른 컴퓨터에서 가져오기(import) 전에 크기를 세고 미리보기를 만든다.',
    args: {
      path: '보내는 쪽 폴더 절대 경로(그 쪽 작업 루트 안)',
      target: '받는 위치 절대 경로.',
      git: '.git 을 넣을지.',
      include: '이 하위 폴더(상대 경로)만 보낸다',
    },
  },
  'request.transfer-folder-retarget': {
    doc: '미리보기한 폴더 복사의 받는 위치만 바꿔 다시 미리본다(꾸러미를 다시 만들거나 보내지 않는다).',
    args: {
      target: '받는 위치 절대 경로.',
    },
  },
  'request.transfer-inspect': {
    doc: '받은 꾸러미(<앱 데이터>/transfer/in/<packageId>)를 열어 미리보기를 만든다.',
  },
  'request.transfer-mcp': {
    doc: '미리보기한 MCP 꾸러미를 받는 쪽에 끈 채로 저장한다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key, choice 는 create·copy·skip)',
    },
  },
  'request.transfer-mcp-inspect': {
    doc: 'MCP 서버 정의(값 없음)를 보내거나 가져오기 전에 미리보기를 만든다.',
    args: {
      ids: '보내는 쪽 서버 번호들',
    },
  },
  'request.transfer-notes': {
    doc: '미리보기한 메모 꾸러미를 받는 쪽에 넣는다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key, choice 는 create·copy·skip·overwrite)',
    },
  },
  'request.transfer-notes-inspect': {
    doc: '메모를 다른 컴퓨터로 보내거나(send) 다른 컴퓨터에서 가져오기(import) 전에 미리보기를 만든다.',
    args: {
      ids: '보낼 메모 번호들.',
    },
  },
  'request.transfer-pane-sets': {
    doc: '미리보기한 세트 꾸러미를 받는 쪽에 넣는다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key.',
      projectTarget: '받는 쪽 프로젝트 번호 또는 \'none\'.',
    },
  },
  'request.transfer-pane-sets-inspect': {
    doc: '분할 칸 세트(와 칸이 가리키는 대화)를 보내거나 가져오기 전에 미리보기를 만든다.',
    args: {
      ids: '보낼 세트 번호들',
    },
  },
  'request.transfer-preview': {
    doc: '미리보기한 복사의 항목 목록을 이어 읽는다(inspect 결과의 항목이 잘렸을 때).',
    args: {
      part: '읽을 목록; 생략하면 items 항목, excluded 제외, needsValue 값 필요, projects 프로젝트 후보, boards 보드 후보',
      offset: '결과의 nextOffset 을 offset 으로 넘긴다; 항목 위치',
    },
  },
  'request.transfer-sessions': {
    doc: '미리보기한 대화 꾸러미를 받는 쪽에 넣는다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key, choice 는 create·copy·append·skip)',
      projectTarget: '받는 쪽 프로젝트 번호 또는 \'none\'(앱 기본 작업 폴더).',
    },
  },
  'request.transfer-sessions-inspect': {
    doc: '대화(고르면 하위 대화까지)를 보내거나 가져오기 전에 미리보기를 만든다.',
    args: {
      ids: '보낼 대화 번호들',
      withChildren: '하위 대화도 함께',
    },
  },
  'request.transfer-skill-candidates': {
    doc: '이 컴퓨터에서 내보낼 수 있는 스킬 폴더를 읽는다(아무것도 바꾸지 않는다).',
  },
  'request.transfer-skills': {
    doc: '미리보기한 스킬 꾸러미를 받는 쪽에 등록한다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key, choice 는 create·copy·skip)',
    },
  },
  'request.transfer-skills-inspect': {
    doc: '스킬 폴더 실물을 보내거나(send) 가져오기(import) 전에 미리보기를 만든다.',
    args: {
      folders: '보내는 쪽 스킬 폴더 절대 경로들(SKILL.md 가 있는 폴더)',
    },
  },
  'request.transfer-themes': {
    doc: '미리 본 테마를 받는 컴퓨터에 새 테마로 저장합니다.',
    args: {
      choices: '항목별 고르기(key 는 미리보기 key, choice 는 create·copy·skip)',
    },
  },
  'request.transfer-themes-inspect': {
    doc: '테마를 보내거나 가져오기 전에 미리봅니다.',
    args: {
      ids: '보내는 쪽 테마 번호들',
    },
  },
  'request.transfer-undo': {
    doc: '덮어쓰기 하나를 되돌린다(덮어쓴 메모·카드를 받기 전 내용으로).',
  },
  'request.transfer-undo-copy': {
    doc: '덮어쓰기 복사를 되돌린다.',
  },
  'request.undo-delete-session': {
    doc: '휴지통에 있는 대화를 되살린다.',
  },
  'request.read-auto-backup': {
    doc: '자동 백업 설정과 백업 목록을 읽는다(times 는 epoch 밀리초).',
  },
  'request.set-auto-backup': {
    doc: '자동 백업을 켜고 끄고 주기와 보관 개수를 바꾼다. 셋을 모두 준다.',
    args: {
      on: '자동 백업을 할지',
      everyDays: '1 은 매일, 7 은 매주',
      keep: '남길 백업 수. 2·3·5·7·14 가운데 하나',
    },
  },
  'request.read-archive': {
    doc: '옛 대화 보관 설정과 대화별 크기를 읽는다(bytes 는 바이트, archivedAt 은 epoch 밀리초).',
  },
  'request.set-archive': {
    doc: '옛 대화 보관의 기간·압축·위치를 바꾼다. 셋을 모두 준다.',
    args: {
      afterDays: '마지막으로 쓴 뒤 보관할 때까지의 날 수(1~3650). null 이면 보관하지 않는다',
      compress: '압축해서 보관할지',
      folder: '새로 보관할 대화를 둘 폴더의 절대 경로. null 이면 앱 데이터 폴더',
    },
  },
  'request.read-trash': {
    doc: '휴지통 목록과 보관 기간을 읽는다(times 는 epoch 밀리초).',
  },
  'request.update-project-filter': {
    args: {
      'rule.groupIds': '그룹 번호 또는 PROJECT_GROUP_NONE.',
    },
  },
  'request.worktree-list': {
    doc: '작업트리·격리 사본 목록 한 쪽을 읽는다(보기 요청, 폰 worktrees.list).',
  },
  'request.worktree-merge': {
    doc: '합치기·충돌 뒤 기준 받기·정리·복구 다시 확인.',
  },
  'request.worktree-merge-view': {
    doc: '합치기·정리 미리보기.',
  },
  'request.worktree-prep': {
    doc: '작업트리 준비를 바꾼다.',
  },
  'request.worktree-prep-view': {
    doc: '작업트리 준비를 읽는다.',
  },
  'request.worktree-status': {
    doc: '작업트리 하나의 지금 상태를 읽는다.',
  },
};
