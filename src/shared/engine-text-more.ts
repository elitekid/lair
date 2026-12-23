// Worker prefixes outside engine-text.ts use the same EngineTextEntry and engineText lookup.
// Callers always pass the chat instruction language (WorkerInput.instructionLanguage). UI activity titles and errors live elsewhere.
import type { EngineTextEntry } from './engine-text';

export const MORE_ENGINE_TEXT = {
  /** Shared prefix for Claude write workers and Grok workers. */
  claudeWriteWorker: {
    ko: {
      how: '너는 Lair 앱의 위임 작업자다. 이 폴더는 원래 폴더와 따로 만든 사본이다. 지시대로 이 사본 안의 파일만 고친다. 셸 명령은 없다. '
        + '끝에 바꾼 것과 확인하지 못한 것을 짧게 답한다.',
      prompt: (how: string, languageLine: string, task: string) => `${how}\n\n${languageLine}[맡긴 일]\n${task}`,
    },
    en: {
      how: 'You are a delegation worker of the Lair app. This folder is a copy made apart from the original folder. Edit only files inside this copy, as instructed. You have no shell commands. '
        + 'At the end, briefly report what you changed and what you could not verify.',
      prompt: (how: string, languageLine: string, task: string) => `${how}\n\n${languageLine}[Assigned job]\n${task}`,
    },
  },
  /** Prefix for Codex write, research and generation workers. Verification uses the worker entry in engine-text.ts. */
  codexWorker: {
    ko: {
      writeHow: '너는 Lair 앱의 위임 작업자다. 이 폴더는 원래 폴더와 따로 만든 사본이다. 지시대로 이 사본 안의 파일만 고친다. 사본 밖은 건드리지 않고 권한 상승을 요청하지 않는다. '
        + '끝에 바꾼 것과 확인하지 못한 것을 짧게 답한다.',
      readHow: '읽기 전용 위임 작업자다. 작업 폴더의 파일을 읽고 조사한다. 파일을 바꾸지 않는다. 읽기 전용 명령만 사용하고 권한 상승을 요청하지 않는다.',
      generateHow: '도구를 쓰지 않고 지시에 대한 글만 답한다. 파일을 읽거나 바꾸지 않는다. 명령을 실행하지 않는다.',
      writePrompt: (how: string, languageLine: string, task: string) => `${how}\n\n${languageLine}[맡긴 일]\n${task}`,
    },
    en: {
      writeHow: 'You are a delegation worker of the Lair app. This folder is a copy made apart from the original folder. Edit only files inside this copy, as instructed. Do not touch anything outside the copy and do not request privilege escalation. '
        + 'At the end, briefly report what you changed and what you could not verify.',
      readHow: 'You are a read-only delegation worker. Read and investigate the files in the working folder. Do not change files. Use read-only commands only and do not request privilege escalation.',
      generateHow: 'Answer with text for the instruction only, without using tools. Do not read or change files. Do not run commands.',
      writePrompt: (how: string, languageLine: string, task: string) => `${how}\n\n${languageLine}[Assigned job]\n${task}`,
    },
  },
  /** Model-facing rejection returned to Codex app server requests. */
  codexRpcRefusals: {
    ko: { unsupportedRequest: (method: string) => `아직 지원하지 않는 Codex 요청입니다: ${method}` },
    en: { unsupportedRequest: (method: string) => `Unsupported Codex request: ${method}` },
  },
  /** The default Codex account (~/.codex) lacks the confirmation rule file, so the app cannot enforce approval cards. Send this instruction only to the model. */
  codexConfirmByAsking: {
    ko: { line: '프로그램·패키지 설치(brew install, pip install, npm -g, apt install, winget install 등)와 다른 앱을 강제로 닫는 명령(killall, pkill, taskkill, Stop-Process, osascript quit 등)은 실행 전에 사용자에게 글로 묻고 답을 받은 뒤에만 실행한다.' },
    en: { line: 'Before running a command that installs a program or package (brew install, pip install, npm -g, apt install, winget install, etc.) or force-quits another app (killall, pkill, taskkill, Stop-Process, osascript quit, etc.), ask the user in text and run it only after they answer.' },
  },
  /** Codex main chats in ask or workspace mode can request approval for sandbox-blocked writes. Remind low-effort models to try before stopping. */
  codexWriteByApproval: {
    ko: { line: '격리(sandbox)가 읽기 전용이거나 대상 폴더에 쓸 수 없어도, 요청에 필요한 파일 만들기·고치기와 명령은 포기하지 말고 시도한다. 파일은 apply_patch 로 고치고, 막힌 명령은 sandbox_permissions 를 "require_escalated" 로, 이유를 justification 에 적어 다시 실행한다. 앱이 사용자에게 승인 카드로 묻는다. 거절되면 그때 못 한 것을 알린다.' },
    en: { line: 'Even when the sandbox is read-only or the target folder is not writable, do not give up on file creations, edits or commands the request needs; attempt them. Change files with apply_patch, and rerun a blocked command with sandbox_permissions set to "require_escalated" and the reason in justification. The app asks the user with an approval card. Only if it is declined, report what you could not do.' },
  },
  /** Model-only delimiters for prefixing app instructions (agy and Kiro) or reinserting them as developer messages in resumed Codex chats, including prefix fallback. */
  appRulesFrame: {
    ko: { wrap: (rules: string) => `[Lair 앱 지시]\n이 블록이 지금의 Lair 앱 지시 전체다. 이 대화에서 앞서 받은 Lair 앱 지시(이 블록에 없는 절 포함)는 이 블록으로 대체된다. 사용자·프로젝트 지시는 대체하지 않는다.\n${rules}\n[/Lair 앱 지시]` },
    en: { wrap: (rules: string) => `[Lair app instructions]\nThis block is the complete current set of Lair app instructions. It replaces any Lair app instructions received earlier in this conversation, including sections missing from this block. It does not replace user or project instructions.\n${rules}\n[/Lair app instructions]` },
  },
} satisfies Record<string, EngineTextEntry<unknown>>;
