// Prevent shell delegation from bypassing app tracking.
// Engines and command mode can invoke user-registered delegation scripts in the shell, sending model work outside the app's tracking.
// For each registered name (shellScripts in settings and shellScripts() in shell-delegation-check.ts), place a matching guidance script under app data.
// Prepend its directory to child engine PATH (engine-path.ts). With no registered names, install nothing and leave PATH unchanged.
// Scripts print two lines of guidance to stderr and exit with code 64.
// Limitation: only PATH lookups are intercepted. Absolute paths such as /Users/<name>/bin/<script> bypass this check.
// service.ts rejects absolute path invocations in command mode text. No hooks are used.
// User terminal panes omit this directory because it is outside the common install directories they append.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellScripts } from './shell-delegation-check';

const EXIT_CODE = 64;
const MESSAGE_KO = '이 앱 안에서는 셸로 모델 위임을 실행하지 않습니다. 앱의 위임 도구(delegate)로 맡기세요.';
const MESSAGE_EN = 'Model delegation is not run from the shell inside this app. Hand the task off with the app\'s delegation tool (delegate).';

let preparedFolder: string | undefined;

/** Guidance script directory, set only after successful preparation with registered names. */
export function shellGuardFolder(): string | undefined {
  return preparedFolder;
}

function scriptText(win32: boolean): string {
  if (win32) {
    return ['@echo off', 'chcp 65001 >nul', `echo ${MESSAGE_KO} 1>&2`, `echo ${MESSAGE_EN} 1>&2`, `exit /b ${EXIT_CODE}`, ''].join('\r\n');
  }
  return ['#!/bin/sh', `printf '%s\\n' '${MESSAGE_KO}' >&2`, `printf '%s\\n' '${MESSAGE_EN.replace(/'/g, `'\\''`)}' >&2`, `exit ${EXIT_CODE}`, ''].join('\n');
}

/** Check for a regular file matching the guidance text. Return undefined if absent or false for another type or content. */
function isGuardFile(file: string, text: string): boolean | undefined {
  let stat;
  try { stat = lstatSync(file); } catch { return undefined; }
  if (!stat.isFile()) return false;
  try { return readFileSync(file, 'utf8') === text; } catch { return false; }
}

/** Write only missing files or files matching the guidance text. Log other files or directories without overwriting them. */
function writeIfChanged(file: string, text: string, mode: number): void {
  const state = isGuardFile(file, text);
  if (state === false) { console.error(`셸 위임 안내 스크립트 건너뜀 · 같은 이름의 다른 파일이 있습니다: ${file}`); return; }
  if (state === undefined) writeFileSync(file, text, { mode });
  if (mode !== 0o644) chmodSync(file, mode);
}

/** On Windows strip .cmd, .bat, .exe or .ps1 and append .cmd for cmd execution. Elsewhere keep stored names. */
function guardFileName(name: string, win32: boolean): string {
  return win32 ? `${name.replace(/\.(?:sh|cmd|bat|ps1|exe)$/i, '')}.cmd` : name;
}

/**
 * At startup and on registration changes, clean stale files in shell-guard/bin under app data and create only registered guidance scripts. Avoid rewriting identical files.
 * With no names leave the directory empty and add nothing to PATH. On failure only log it, leave PATH unchanged and allow the app to proceed.
 */
export function prepareShellDelegationGuard(dataDirectory: string): void {
  try {
    const folder = join(dataDirectory, 'shell-guard', 'bin');
    const names = shellScripts();
    const win32 = process.platform === 'win32';
    const wanted = new Set(names.map(name => guardFileName(name, win32)));
    const text = scriptText(win32);
    let existing: string[] = [];
    try { existing = readdirSync(folder); } catch { /* Directory does not exist yet. */ }
    // Delete only unlisted regular files matching the current guidance text. Preserve subdirectories and differing files. Never delete recursively.
    for (const file of existing) if (!wanted.has(file) && isGuardFile(join(folder, file), text) === true) rmSync(join(folder, file), { force: true });
    if (!names.length) { preparedFolder = undefined; return; }
    mkdirSync(folder, { recursive: true });
    for (const file of wanted) writeIfChanged(join(folder, file), text, win32 ? 0o644 : 0o755);
    preparedFolder = folder;
  } catch (error) {
    preparedFolder = undefined;
    console.error(`셸 위임 안내 스크립트 준비 실패 · ${error instanceof Error ? error.message : String(error)}`);
  }
}
