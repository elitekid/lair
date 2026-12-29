// Model-facing text of the computer tool: description, arguments and results. The long instructions are in src/backend/computer-guide.ts.
import type { EngineTextEntry } from './engine-text';
import type { ComputerPermission } from './computer-use';

const PERMISSION_NAMES = {
  ko: { screen: '화면 및 시스템 오디오 녹음', input: '손쉬운 사용' },
  en: { screen: 'Screen & System Audio Recording', input: 'Accessibility' },
} as const;

export const COMPUTER_TOOL_TEXT = {
  description: {
    ko: '이 Mac의 앱을 사용자의 창 뒤에서 조작한다. 뒤에서 안 되는 동작만 잠깐 앞에서 하고 되돌린다. 클립보드는 건드리지 않는다. 앱 화면을 봐야 하거나 앱 안에서 눌러야 하는 일에만 쓰고, 파일·셸·미리보기 브라우저로 되는 일은 그쪽을 쓰되, 사용자가 앱 이름을 대거나 화면에서 하라고 한 일은 그 창에서 한다. 이 요청의 첫 호출은 app 만 넣는다. 그러면 code 쓰는 법과 그 앱의 지금 창 상태가 온다. 그다음부터 code 로 일을 끝까지 한다. 이미 허락된 도구이니 따로 묻지 않는다. 앱을 조작하면 끝나는 요청에는 작업 카드도 진행 줄도 쓰지 말고 바로 이 도구를 부르고, 끝나면 결과만 몇 줄로 답한다.',
    en: 'Operate apps on this Mac behind the user\'s windows, coming to the front only for what cannot be done behind and leaving the clipboard alone. Use it only for work that needs an app\'s own window; use files, the shell or the preview browser when they can do it, except that work the user asked for in a named app or on screen is done in that window. In a request, first call it with app only: the reply explains how to write code and shows that app\'s window. Then finish the work with code. The tool is already allowed, so do not ask first. For a request that is only work in apps, write no work card and no progress lines: call this tool straight away, and when done answer with the result in a few lines.',
  },
  /** Windows and Linux. There the clipboard may carry text for a moment and X11 has no input behind a window. */
  descriptionElsewhere: {
    ko: '이 컴퓨터의 앱을 조작한다. 되는 것은 사용자의 창 뒤에서 하고, 뒤에서 안 되는 동작은 잠깐 앞에서 하고 되돌린다. 클립보드 내용은 그대로 둔다. 앱 화면을 봐야 하거나 앱 안에서 눌러야 하는 일에만 쓰고, 파일·셸·미리보기 브라우저로 되는 일은 그쪽을 쓰되, 사용자가 앱 이름을 대거나 화면에서 하라고 한 일은 그 창에서 한다. 이 요청의 첫 호출은 app 만 넣는다. 그러면 code 쓰는 법과 그 앱의 지금 창 상태가 온다. 그다음부터 code 로 일을 끝까지 한다. 이미 허락된 도구이니 따로 묻지 않는다. 앱을 조작하면 끝나는 요청에는 작업 카드도 진행 줄도 쓰지 말고 바로 이 도구를 부르고, 끝나면 결과만 몇 줄로 답한다.',
    en: 'Operate apps on this computer, behind the user\'s windows where the app allows it, coming to the front for the moment for what cannot be done behind and leaving the clipboard as it was. Use it only for work that needs an app\'s own window; use files, the shell or the preview browser when they can do it, except that work the user asked for in a named app or on screen is done in that window. In a request, first call it with app only: the reply explains how to write code and shows that app\'s window. Then finish the work with code. The tool is already allowed, so do not ask first. For a request that is only work in apps, write no work card and no progress lines: call this tool straight away, and when done answer with the result in a few lines.',
  },
  app: { ko: '일할 앱의 영어 파일 이름(예: TextEdit, Finder). 앞으로 나오지 않게 연다.', en: 'English file name of the app to work in (TextEdit, Finder). It opens without coming to the front.' },
  appElsewhere: { ko: '일할 앱의 이름이나 실행 파일 이름(예: Notepad, gedit).', en: 'Name or program name of the app to work in (Notepad, gedit).' },
  code: { ko: '실행할 JavaScript. 첫 호출의 답이 알려 주는 함수만 쓴다.', en: 'JavaScript to run, using the functions the first call explains.' },
  observe: { ko: 'true 면 조작 없이 창 상태만 읽는다. app·code 와 함께 쓰지 않는다.', en: 'true: only read the window, operating nothing. Not together with app or code.' },
  view: { ko: '바로 앞 결과가 view 를 줬으면 그 값.', en: 'The view the last result gave, if it gave one.' },
  needArgument: { ko: 'app, code, observe 중 하나를 넣으세요.', en: 'Pass app, code or observe.' },
  observeAlone: { ko: 'observe 는 app·code 없이 넣으세요.', en: 'Pass observe without app and code.' },
  discarded: {
    ko: '이 호출은 실행하지 않았습니다. 앞 결과가 달라져서 그 전에 쓴 계획을 버렸습니다. 마지막 결과를 보고 다시 쓰고, 그 결과가 view 를 줬으면 넣으세요. 없으면 {"observe": true} 로 먼저 보세요.',
    en: 'This call was not run: an earlier result changed what it was written from. Write again from the latest result and pass its view if it gave one; if it gave none, call with {"observe": true} first.',
  },
  next: {
    ko: (view: string) => `이 요청에서 다음 app·code 호출에는 view: "${view}" 를 넣고, 이전 계획이 아니라 이 결과를 보고 새로 쓰세요.`,
    en: (view: string) => `Pass view: "${view}" with the next app or code call in this request, and write that call from this result, not from the earlier plan.`,
  },
  closed: {
    ko: '마지막 입력이 전달됐는지 알 수 없어서 이 요청에서는 더 조작하지 않습니다. 같은 일을 다시 시도하지 말고, {"observe": true} 로 결과를 확인한 뒤 확인하지 못한 것을 사용자에게 알려 주세요.',
    en: 'Whether the last input arrived is not known, so nothing more is operated in this request. Do not repeat the action: check with {"observe": true} and tell the user what is not confirmed.',
  },
  noDone: { ko: '(done() 없이 끝났습니다)', en: '(the program ended without done())' },
  unfinished: { ko: '새 조작 없이 say() 만 되풀이해서 끝내지 못한 것으로 멈췄습니다. 다 했다고 하지 말고, 무엇을 했고 무엇을 왜 못 했는지 사용자에게 알려 주세요.', en: 'Stopped as not finished: the programs only repeated say() without a new step. Do not call it done; tell the user what was done, what was not and why.' },
  state: {
    ko: (app: string, title: string, size: string) => `일하는 앱: ${app}\n창: "${title}" ${size}`,
    en: (app: string, title: string, size: string) => `App you work in: ${app}\nWindow: "${title}" ${size}`,
  },
  scale: { ko: (scale: string) => ` (그림 배율 ${scale}: 그림의 픽셀을 이 값으로 나누면 좌표)`, en: (scale: string) => ` (image scale ${scale}: divide image pixels by it)` },
  moreGuide: { ko: '설명은 더 있습니다. 코드를 쓰기 전에 {"observe": true} 로 한 번 불러 나머지와 창을 받으세요.', en: 'The instructions go on. Before writing code, call once with {"observe": true} to get the rest and the window.' },
  noTree: { ko: '(읽을 수 있는 요소가 없습니다. 그림이나 ocr() 로 보세요)', en: '(no accessible elements; see the image or use ocr())' },
  stopped: { ko: '사용자가 이 요청의 컴퓨터 조작을 멈췄습니다. 이 요청에서는 다시 쓰지 말고, 어디까지 했는지 알려 주세요.', en: 'The user stopped computer use for this request. Do not use it again in this request; say how far you got.' },
  permission: {
    ko: (missing: readonly ComputerPermission[]) => `macOS 권한이 아직 없습니다: ${missing.map(name => PERMISSION_NAMES.ko[name]).join(', ')}. 시스템 설정 > 개인정보 보호 및 보안에서 Lair 를 켜고 다시 요청하면 된다고 알려 주세요.`,
    en: (missing: readonly ComputerPermission[]) => `macOS permissions are still missing: ${missing.map(name => PERMISSION_NAMES.en[name]).join(', ')}. Tell the user to turn on Lair in System Settings > Privacy & Security and ask again.`,
  },
  ended: { ko: '요청이 끝나 컴퓨터 조작을 멈췄습니다.', en: 'The request ended, so computer use was stopped.' },
  failed: { ko: (reason: string) => `컴퓨터 조작 도구가 답하지 않았습니다. ${reason}`, en: (reason: string) => `The computer tool did not answer. ${reason}` },
} satisfies Record<string, EngineTextEntry<unknown>>;
