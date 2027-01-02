import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Approval, Session, Turn } from '../shared/contracts';
import { wire, wireLocal, WireError, type WireText } from '../shared/i18n/wire';
import { inside } from './broad-scope';
import { findCommandAllow } from './command-allows';
import { confirmKind } from './agent-tools-native';
import type { ApprovalDecision, EngineApproval } from './engine-contract';
import { APPROVAL_COMMAND_MAX, APPROVAL_DETAILS_MAX, PATH_MAX } from './input-limits';
import { runFoldersOf } from './output-folder';
import { hasLinkPiece, withinPath } from './path-compare';
import { redactProviderKeys } from './provider-accounts';
import { firstLine } from './requests/common';
import { storeNative } from './store-native';
import { wireReason } from './wire-reason';
import { intoGit } from './write-guard';

/** Approval notification key. Use a file change or command label for empty commands. Render keyed command text in both languages here since this runs only when opening an approval. */
function approvalNoticeI18n(request: EngineApproval): WireText {
  if (!firstLine(request.command, 80)) {
    const label = wire(request.kind === 'file-change' ? 'wireWork.attention.fileChange' : 'wireWork.attention.runCommand');
    const reasons = { reason: wireLocal(label, '', 'ko'), reasonEn: wireLocal(label, '', 'en') };
    return wire('wireWork.attention.approvalNotice', reasons);
  }
  const drawn = wireReason(Object.assign(new Error(request.command), request.commandI18n ? { i18n: request.commandI18n } : {}));
  const reasons = { reason: firstLine(drawn.reason, 80), reasonEn: firstLine(drawn.reasonEn, 80) };
  return wire('wireWork.attention.approvalNotice', reasons);
}

/**
 * Route approval requests.
 * deps supplies only the service functions used here.
 */
export interface ApprovalRouteDeps {
  /** Canonical app data path computed once at service creation. Exclude it from automatic workspace approval. */
  dataDirectory: string;
  approvalClosed(session: Session, turn: Turn, signal: AbortSignal): boolean;
  checkedProject(path: string, name?: string): string;
  openApproval(session: Session, turn: Turn, signal: AbortSignal,
    fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'reasonI18n' | 'detailsI18n' | 'repeat' | 'questions' | 'elicitation' | 'origin' | 'url' | 'tabId' | 'mcp' | 'appAction' | 'browserAction'>, body: string, bodyI18n?: WireText): { decision: Promise<ApprovalDecision> };
  autoApprove(session: Session, turn: Turn, fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'mcp' | 'repeat'>, allowedBy?: 'session'): ApprovalDecision;
}

/**
 * Check that every target is inside a workspace root without traversing links. Resolve relative paths against the working directory.
 * Check the nearest existing ancestor for missing files. Return false to prompt on unknowns or errors.
 * extraRoots holds additional project directories fixed at request start. Check links relative to the containing root.
 * Always prompt for the canonical dataDirectory or descendants by string comparison so selecting home cannot silently allow app DB changes.
 */
export async function insideWorkspace(root: string, paths: string[], extraRoots: string[] = [], dataDirectory = ''): Promise<boolean> {
  try {
    if (!paths.length) return false;
    for (const given of paths) {
      if (typeof given !== 'string' || !given || given.length > PATH_MAX || given.includes('\0') || given.split(/[\\/]/).includes('..')) return false;
      const target = resolve(root, given);
      if (dataDirectory && inside(dataDirectory, target)) return false;
      const base = [root, ...extraRoots].find(candidate => withinPath(candidate, target));
      if (!base) return false;
      // A changed real path may mean the extra root became a link leading outside it. Prompt again.
      if (base !== root && await realpath(base) !== base) return false;
      let existing = target;
      while (!await lstat(existing).then(() => true, () => false)) {
        const parent = dirname(existing);
        if (parent === existing || !withinPath(base, parent)) return false;
        existing = parent;
      }
      if (await hasLinkPiece(existing, base)) return false;
    }
    return true;
  } catch { return false; }
}

export function createApprovalRoute(deps: ApprovalRouteDeps) {
  /** Only regular engine runs (onApproval) set fromRun. Delegated app commands skip persistent chat permissions. */
  function requestApproval(session: Session, turn: Turn, request: EngineApproval, fromRun = false): Promise<ApprovalDecision> {
    if (deps.approvalClosed(session, turn, request.signal)) return Promise.resolve('cancel');
    deps.checkedProject(session.projectPath);
    // A command may run in any folder: the card and the allowlist show and match its cwd. Rejecting the cwd here would end the whole run with an unknown result.
    const bounded = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length <= maximum;
    if (!['command', 'file-change'].includes(request.kind) || !bounded(request.cwd, PATH_MAX)
      || !isAbsolute(request.cwd) || (request.command !== undefined && !bounded(request.command, APPROVAL_COMMAND_MAX))
      || (request.reason !== undefined && !bounded(request.reason, 65536))
      || (request.details !== undefined && !bounded(request.details, APPROVAL_DETAILS_MAX))) {
      throw new WireError(wire('wireRequests.approval.unsafeDisplay'), '승인할 행동의 정보를 안전하게 표시할 수 없어 실행을 멈췄어.');
    }
    const fields = { ...(bounded(request.itemId, 200) ? { itemId: request.itemId } : {}), kind: request.kind,
      command: request.command, cwd: request.cwd, reason: request.reason, details: request.details, reasonI18n: request.reasonI18n, detailsI18n: request.detailsI18n,
      ...(request.commandI18n ? { commandI18n: request.commandI18n } : {}),
      // If redaction changes the stored and displayed command, omit the marker so this text cannot become an allowlist key.
      ...(request.repeat && request.command !== undefined && redactProviderKeys(request.command) === request.command ? { repeat: request.repeat } : {}) };
    const ask = () => deps.openApproval(session, turn, request.signal, fields,
      `승인이 필요해 · ${firstLine(request.command, 80) || (request.kind === 'file-change' ? '파일 변경' : '명령 실행')}`, approvalNoticeI18n(request)).decision;
    // Centralize approval mode checks here. Prompt if no mode was pinned.
    const mode = turn.execution?.approval ?? 'ask';
    // In ask and workspace modes, confirm app or package installs and forced app termination. Skip this check for full access and honor persistent chat permissions.
    const confirm = mode !== 'full' && request.kind === 'command' && request.command ? confirmKind(request.command) : undefined;
    // Match the pinned engine, tool, command and working directory.
    const matched = mode !== 'full' && Boolean(fields.repeat && request.command !== undefined && turn.execution
      && findCommandAllow(session.commandAllows, { engine: turn.execution.engine, tool: fields.repeat.tool, command: request.command, cwd: request.cwd }));
    const native = storeNative<{
      apRoute(full: boolean, workspace: boolean, targets: boolean, confirm: 'none' | 'install' | 'force-quit', main: boolean, repeat: boolean, matched: boolean): number;
      apTargets(git: boolean, closed: boolean, inside: boolean): number;
    }>();
    // Codes from native/checkpoints/approval_route.pruv.
    const route = native.apRoute(mode === 'full', mode === 'workspace', Boolean(request.targets), confirm ?? 'none', fromRun, Boolean(fields.repeat), matched);
    if (route === 1 || route === 2) {
      // Prefer a localized reason over engine text such as a Korean Codex justification.
      fields.reason = route === 1 ? /* i18n-keep: legacy Korean field paired with a localization key */ '앱이나 패키지를 이 컴퓨터에 설치하는 명령이라 확인을 받습니다.'
        : /* i18n-keep: legacy Korean field paired with a localization key */ '다른 앱을 강제로 닫는 명령이라 확인을 받습니다.';
      fields.reasonI18n = wire(route === 1 ? 'wireExtra.approval.confirmInstall' : 'wireExtra.approval.confirmForceQuit');
      return ask();
    }
    if (route === 3) return Promise.resolve(deps.autoApprove(session, turn, fields));
    if (route === 4) return Promise.resolve(deps.autoApprove(session, turn, fields, 'session'));
    if (route === 5 && request.targets) {
      // Only main runs (fromRun) extend access to extra directories. Delegated app commands retain their original scope.
      const root = turn.execution!.projectPath, extra = fromRun ? runFoldersOf(turn.execution) : undefined;
      // Workspace mode would approve a .git inside these folders like any other file. Refuse those writes when the engine names the target.
      const git = intoGit([root, ...extra ?? []], request.targets.paths.map(path => resolve(root, path)));
      if (native.apTargets(git, false, false) === 7) return Promise.resolve('decline');
      return insideWorkspace(root, request.targets.paths, extra, deps.dataDirectory).then(inside => {
        const after = native.apTargets(git, deps.approvalClosed(session, turn, request.signal), inside);
        if (after === 6) return 'cancel' as const;
        return after === 3 ? deps.autoApprove(session, turn, fields) : ask();
      });
    }
    return ask();
  }

  return { requestApproval };
}
