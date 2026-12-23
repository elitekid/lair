// Right panel text views for handoffs, compaction, text panels, instructions and rule files.
import { t as fpText } from '../../shared/i18n/file-preview.js';
import { t as commonText } from '../../shared/i18n/common.js';
import { type Compaction, type RuleFile, type RuleFileSave, type RuleFileView, type Turn } from '../../shared/contracts.js';
import type { EngineId } from '../../shared/core-types.js';
import { originName } from '../engine-label.js';
import { appInstructions, appInstructionsViewNote } from '../../logic/app-instructions.js';
import { pathWithin, unsavedEditPaths } from '../edit-drafts.js';
import { uiLanguage, uiLocale } from '../../shared/i18n/core.js';
import { wireLocal } from '../../shared/i18n/wire.js';
import { appToolsBlock } from '../app-action-approval.js';
import { confirmDialog, toast } from '../modals.js';
import { app, scheduleRender, setRightPanel } from '../state.js';
import { basename, formatElapsed, messageOf, node } from '../util.js';
import { onRulesStamp } from '../rules-stamp.js';
import { openMemory } from '../memory.js';
export { openInstructions } from '../common-rules.js';
export { mountMemory, unmountMemory, memoryEditing, memorySaving, setMemoryDestination } from '../common-memory.js';
import { commonMemoryRulesNodes } from '../common-memory.js';
import { type PreviewContext, preview, quietOpen, joinFolder, el, showTextTitle, textPanelCurrent, updateWorkspaceSplit, stashListPanel, setTextMeta, setTextBack, type TextMeta } from './viewer.js';
import { closeContextMenuIn, type MenuGroup } from '../context-menu.js';
import { panelBack, panelRow, panelRowTitle } from '../panel-kit.js';
import { releaseProjectEditor, renderPathbar, addReturnRecheck } from './project-editor.js';

function engineName(id: string): string {
  return originName(id);
}

function charsLabel(chars: number): string {
  if (uiLanguage() !== 'ko') return fpText('filePreview.chars', { n: chars < 1000 ? chars.toLocaleString(uiLocale()) : new Intl.NumberFormat(uiLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(chars) });
  return chars >= 10_000 ? fpText('filePreview.charsMan', { n: (Math.round(chars / 1000) / 10).toLocaleString(uiLocale()) }) : fpText('filePreview.chars', { n: chars.toLocaleString(uiLocale()) });
}

/** One-line handoff summary shared by the conversation notice and viewer header. */
export function handoffSummary(turn: Turn): string {
  const handoff = turn.handoff;
  if (!handoff) return '';
  const to = engineName(turn.execution?.engine ?? 'codex');
  const from = handoff.from.map(engineName).join('·') || fpText('filePreview.handoff.earlier');
  // First handoff to the new engine conversation after restart
  const restart = handoff.restart;
  const head = handoff.recovered ? fpText('filePreview.handoff.recovered', { to, from })
    : restart ? fpText('filePreview.handoff.restart', { to })
      : handoff.mode === 'delta' ? fpText('filePreview.handoff.delta', { to, from }) : fpText('filePreview.handoff.full', { to, from });
  // Note when a compaction summary replaces earlier requests omitted due to limits.
  const summary = handoff.summary;
  const omitted = !handoff.omitted ? ''
    : summary && summary.covers >= handoff.omitted ? fpText('filePreview.handoff.omittedSummary', { n: handoff.omitted, engine: engineName(summary.engine) })
      : summary ? fpText('filePreview.handoff.omittedPartial', { n: handoff.omitted, covers: summary.covers }) : fpText('filePreview.handoff.omitted', { n: handoff.omitted });
  return [head, handoff.turns || !restart ? fpText('filePreview.handoff.turns', { n: handoff.turns }) : '',
    restart ? fpText('filePreview.handoff.restartTurns', { n: restart.turns, docs: restart.documents ?? 0 }) : '',
    summary ? fpText('filePreview.handoff.hasSummary') : '', handoff.decisions ? fpText('filePreview.handoff.decisions', { n: handoff.decisions }) : '',
    handoff.attachments ? fpText('filePreview.handoff.attachments', { n: handoff.attachments }) : '', charsLabel(handoff.chars), omitted, handoff.clipped ? fpText('filePreview.handoff.clipped') : '']
    .filter(Boolean).join(' · ');
}

/**
 * Show the full handoff prepended to the request in file preview. This text has no file, so omit saving a copy
 * and attaching to the next request. Load on open because UI state lacks the full text.
 */
export async function openHandoff(sessionId: string, turn: Turn, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !turn.handoff) return;
  const ticket = ++preview.revision;
  stashListPanel();
  preview.target = undefined;
  preview.context = { sessionId, turnId: turn.id, jumpKind: 'attachment', sourceLabel: fpText('filePreview.handoff.source', { engine: engineName(turn.execution?.engine ?? 'codex') }),
    prompt: turn.prompt };
  preview.path = '';
  preview.exportFailed = false;
  preview.opener = opener;
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  showTextTitle(fpText('filePreview.handoff.title'));
  setTextMeta();
  el('file-preview-content').replaceChildren(node('p', 'lair-preview-notice', fpText('filePreview.handoff.loading')));
  scheduleRender();
  queueMicrotask(() => el('file-panel-close').focus());
  const stillCurrent = () => textPanelCurrent(ticket);
  try {
    const { text } = await window.lair.readHandoff(sessionId, turn.id);
    if (!stillCurrent()) return;
    // Split app-generated summary text only for display. Use the first line for path bar facts and the rest for the info popup.
    const [headLine, ...restLines] = fpText('filePreview.handoff.pathNote', { summary: handoffSummary(turn) }).split('\n');
    setTextMeta({ parts: [headLine], lines: restLines.filter(Boolean), notices: [fpText('filePreview.handoff.notice')], chip: fpText('filePreview.info.delivery') });
    el('file-preview-content').replaceChildren(node('pre', 'lair-preview-text', text));
  } catch (reason) {
    if (stillCurrent()) el('file-preview-content').replaceChildren(node('p', 'lair-inline-error', fpText('filePreview.handoff.loadFailed', { reason: messageOf(reason) })));
  } finally { scheduleRender(); }
}

/** Abbreviate token counts from 10,000 upward in Korean ten-thousands or English thousands (19K). */
export function tokenLabel(value: number): string {
  if (value < 10_000) return value.toLocaleString(uiLocale());
  if (uiLanguage() !== 'ko') return new Intl.NumberFormat(uiLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(value);
  return fpText('filePreview.tokenMan', { n: (Math.round(value / 1000) / 10).toLocaleString(uiLocale()) });
}

/**
 * One-line compaction record shared by chat and the summary viewer header. Show only the first line of failures.
 */
export function compactionSummary(item: Compaction, folded = 0): string {
  const engine = engineName(item.engine);
  // Use the first line of the stored error key localized to the current UI language. Fall back to stored text for unreadable keys.
  const failure = () => wireLocal(item.errorI18n, item.error || fpText('filePreview.compaction.unknownReason')).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '').split('\n')[0];
  // Distinguish summaries for engine switches because they leave the engine conversation intact.
  // Restart here. The conversation row separately adds the previous record count.
  if (item.restart) {
    // Identify AI-initiated tool restarts with an AI prefix and include the reason.
    const ai = Boolean(item.restart.auto);
    const reason = failure();
    if (item.status === 'running') return fpText('filePreview.compaction.restartRunning', { ai, engine });
    if (item.status === 'interrupted') return fpText('filePreview.compaction.restartInterrupted', { ai });
    if (item.status === 'unknown') return fpText('filePreview.compaction.restartUnknown', { ai });
    if (item.status === 'failed') return fpText('filePreview.compaction.restartFailed', { ai, reason });
    const docs = item.restart.documents.length ? fpText('filePreview.compaction.docs', { n: item.restart.documents.length }) : '';
    if (item.restart.auto) return [fpText('filePreview.compaction.restartDoneAi'), item.restart.reason, folded ? fpText('filePreview.compaction.priorTurns', { n: folded }) : '', docs].filter(Boolean).join(' · ');
    return [fpText('filePreview.compaction.restartDone'), folded ? fpText('filePreview.compaction.priorTurns', { n: folded }) : '', item.restart.newWork ? '' : fpText('filePreview.compaction.engineSummary', { engine }), docs].filter(Boolean).join(' · ');
  }
  if (item.kind === 'summary') {
    if (item.status === 'running') return fpText('filePreview.compaction.summaryRunning', { engine });
    if (item.status === 'interrupted') return fpText('filePreview.compaction.summaryInterrupted');
    if (item.status === 'unknown') return fpText('filePreview.compaction.summaryUnknown');
    if (item.status === 'failed') return fpText('filePreview.compaction.summaryFailed', { reason: failure() });
    const chars = item.summaryChars !== undefined ? fpText('filePreview.chars', { n: item.summaryChars.toLocaleString(uiLocale()) }) : '';
    const took = item.durationMs !== undefined ? formatElapsed(Math.max(1, Math.round(item.durationMs / 1000))) : '';
    return [fpText('filePreview.compaction.summaryDone'), engine, chars, took].filter(Boolean).join(' · ');
  }
  // Mark app compactions triggered by exceeding the configured threshold as automatic.
  const auto = item.trigger === 'auto';
  if (item.status === 'running') return fpText('filePreview.compaction.running', { auto, engine });
  if (item.status === 'interrupted') return fpText('filePreview.compaction.interrupted', { auto });
  if (item.status === 'unknown') return fpText('filePreview.compaction.unknown', { auto });
  if (item.status === 'failed') return fpText('filePreview.compaction.failed', { auto, reason: failure() });
  // The trailing number measures only the summary and retained conversation, excluding other context after compaction.
  const tokens = item.preTokens !== undefined && item.postTokens !== undefined
    ? fpText('filePreview.compaction.tokens', { pre: tokenLabel(item.preTokens), post: tokenLabel(item.postTokens) }) : '';
  const seconds = item.durationMs !== undefined ? formatElapsed(Math.max(1, Math.round(item.durationMs / 1000))) : '';
  return [fpText('filePreview.compaction.done', { auto }), engine, tokens, seconds].filter(Boolean).join(' · ');
}

/**
 * Show the engine's continuation summary after compaction in file preview. As for handoffs, omit saving copies and attaching to the next request.
 * Load on open because UI state lacks the summary.
 */
export async function openCompaction(sessionId: string, item: Compaction, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !item.hasSummary) return;
  const ticket = ++preview.revision;
  stashListPanel();
  preview.target = undefined;
  preview.context = { sessionId, sourceLabel: item.restart?.newWork ? fpText('filePreview.compaction.sourceNewWork') : fpText('filePreview.compaction.source', { engine: engineName(item.engine), handoff: item.kind === 'summary' }) };
  preview.path = '';
  preview.exportFailed = false;
  preview.opener = opener;
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  showTextTitle(fpText(item.restart ? 'filePreview.compaction.titleRestart' : item.kind === 'summary' ? 'filePreview.compaction.titleHandoff' : 'filePreview.compaction.titleCompact'));
  setTextMeta();
  el('file-preview-content').replaceChildren(node('p', 'lair-preview-notice', fpText('filePreview.compaction.loading')));
  scheduleRender();
  queueMicrotask(() => el('file-panel-close').focus());
  const stillCurrent = () => textPanelCurrent(ticket);
  try {
    const { text: stored } = await window.lair.readCompaction(sessionId, item.id);
    if (!stillCurrent()) return;
    // Localize only the app's trailing truncation notice. Preserve stored text on metadata mismatch or unreadable keys.
    const tail = item.summaryTail;
    const text = tail && Number.isInteger(tail.chars) && tail.chars > 0 && tail.chars <= stored.length
      ? stored.slice(0, -tail.chars) + wireLocal(tail.i18n, stored.slice(-tail.chars)) : stored;
    // Use handoff summaries without shortening the engine conversation.
    const summary = item.kind === 'summary';
    // Include the restart summary with selected documents in the new engine conversation's first handoff.
    const docs = item.restart?.documents ?? [];
    const notice = fpText(item.restart?.newWork ? 'filePreview.compaction.noticeNewWork' : item.restart ? 'filePreview.compaction.noticeRestart' : summary ? 'filePreview.compaction.noticeHandoff' : 'filePreview.compaction.noticeCompact', { docs: docs.length });
    // Split app-generated summary text only for display. Use the first line for path bar facts and the rest for the info popup.
    const [headLine, ...restLines] = fpText(item.restart?.newWork ? 'filePreview.compaction.pathNoteNewWork' : item.restart ? 'filePreview.compaction.pathNoteRestart' : summary ? 'filePreview.compaction.pathNoteHandoff' : 'filePreview.compaction.pathNoteCompact', { summary: compactionSummary(item), engine: engineName(item.engine) }).split('\n');
    setTextMeta({ parts: [headLine], lines: restLines.filter(Boolean), notices: [notice] });
    el('file-preview-content').replaceChildren(
      ...(docs.length ? [node('p', 'lair-preview-notice lair-restart-doclist', `${fpText('filePreview.compaction.docsHeading')}\n${docs.map(doc => `${doc.name} (${fpText(doc.source === 'result' ? 'filePreview.compaction.docResult'
        : doc.source === 'project' ? 'filePreview.compaction.docProject' : doc.mode === 'copy' ? 'filePreview.compaction.docCopy' : 'filePreview.compaction.docReference')}) · ${doc.path}`).join('\n')}`)] : []),
      // Next instructions left by AI
      ...(item.restart?.next ? [node('p', 'lair-preview-notice lair-restart-next-title', fpText('filePreview.compaction.nextTitle')), node('p', 'lair-preview-notice lair-restart-doclist', item.restart.next)] : []),
      node('pre', 'lair-preview-text', text));
  } catch (reason) {
    if (stillCurrent()) el('file-preview-content').replaceChildren(node('p', 'lair-inline-error', fpText('filePreview.compaction.loadFailed', { reason: messageOf(reason) })));
  } finally { scheduleRender(); }
}

/**
 * Start a non-file text preview using the handoff and compaction layout. Omit saving copies and attaching to the next request.
 * Render late content only while the returned ID still matches.
 */
export function beginTextPanel(title: string, context: PreviewContext, opener: HTMLElement, loading?: string): number {
  watchReturn();
  releaseProjectEditor();
  renderPathbar(undefined);
  const ticket = ++preview.revision;
  stashListPanel();
  preview.target = undefined;
  preview.context = context;
  preview.path = '';
  preview.exportFailed = false;
  preview.opener = opener;
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  showTextTitle(title);
  setTextMeta();
  el('file-preview-content').replaceChildren(node('p', 'lair-preview-notice', loading ?? ''));
  scheduleRender();
  if (!quietOpen) queueMicrotask(() => el('file-panel-close').focus());
  return ticket;
}

/**
 * Open non-file text and fill it from load unless another view opened or the backend disconnected
 * while loading delegation results.
 */
export async function showTextPanel(title: string, context: PreviewContext, opener: HTMLElement, loading: string,
  load: () => Promise<{ nodes: HTMLElement[]; meta?: TextMeta }>, failure: string) {
  if (app.backendUnavailable || app.restarting) return;
  const ticket = beginTextPanel(title, context, opener, loading);
  const current = () => textPanelCurrent(ticket);
  try {
    const { nodes, meta } = await load();
    // Leave both row and body untouched if another panel opened meanwhile.
    if (current()) { setTextMeta(meta); el('file-preview-content').replaceChildren(...nodes); }
  } catch (reason) {
    if (current()) el('file-preview-content').replaceChildren(node('p', 'lair-inline-error', `${failure} ${messageOf(reason)}`));
  } finally { scheduleRender(); }
}

const RULE_KIND_KEYS = { user: 'filePreview.rules.kindUser', project: 'filePreview.rules.kindProject', local: 'filePreview.rules.kindLocal', managed: 'filePreview.rules.kindManaged', memory: 'filePreview.rules.kindMemory', other: 'filePreview.rules.kindOther' } as const satisfies Record<RuleFile['kind'], string>;
const ruleKindLabel = (kind: RuleFile['kind']): string => fpText(RULE_KIND_KEYS[kind]);

function running(turn: Turn): boolean { return turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping'; }

/** One-line applied rules summary shared by the progress row and panel header. */
export function rulesSummary(turn: Turn): string {
  const rules = turn.rules;
  if (!rules) return '';
  const engine = engineName(turn.execution?.engine ?? 'codex');
  const files = rules.files === undefined
    ? fpText(running(turn) ? 'filePreview.rules.checking' : 'filePreview.rules.notReported', { engine })
    : rules.files.length ? fpText('filePreview.rules.count', { engine, n: rules.files.length }) : fpText('filePreview.rules.none', { engine });
  const context = turn.context ? fpText('filePreview.rules.context', { tokens: tokenLabel(turn.context.tokens), max: tokenLabel(turn.context.max) }) : '';
  return [files, fpText('filePreview.rules.appInstructions'), context].filter(Boolean).join(' · ');
}

/**
 * Show applied rules in file preview, separating files the engine read itself from app-added instructions.
 * Click files to open their contents read-only.
 */
export function openRules(sessionId: string, turn: Turn, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !turn.rules) return;
  const rules = turn.rules;
  const engine = engineName(turn.execution?.engine ?? 'codex');
  const context: PreviewContext = { sessionId, turnId: turn.id, jumpKind: 'attachment', sourceLabel: fpText('filePreview.rules.source', { engine }), prompt: turn.prompt };
  const ticket = beginTextPanel(fpText('filePreview.rules.title'), context, opener);
  const page: TextListPage = {
    ticket, title: fpText('filePreview.rules.title'), context, meta: { parts: [rulesSummary(turn)], chip: fpText('filePreview.info.rules') },
    paint: () => {
  const nodes: HTMLElement[] = [node('p', 'lair-rules-heading', fpText('filePreview.rules.filesHeading', { engine }))];
  if (!rules.files) {
    nodes.push(node('p', 'lair-preview-notice', running(turn) ? fpText('filePreview.rules.asking', { engine })
      : fpText('filePreview.rules.askNotReported', { engine })));
  } else if (!rules.files.length) nodes.push(node('p', 'lair-preview-notice', fpText('filePreview.rules.reportedNone', { engine })));
  else {
    const list = node('ul', 'lair-rules-files');
    for (const file of rules.files) {
      // Show filename first and truncate long folder paths from the start to preserve the end. Use directional marks to keep slashes positioned.
      const folder = node('span', 'lair-rules-path', `\u200e${file.path.slice(0, file.path.length - basename(file.path).length)}\u200e`);
      folder.title = file.path;
      const kind = node('span', 'lair-rules-kind', file.kind === 'other' && file.label ? file.label : ruleKindLabel(file.kind));
      const row = panelRow({
        tag: 'li', cls: 'lair-rules-file lair-text-file', key: file.path, title: panelRowTitle(kind, basename(file.path)), sub: folder,
        ...(file.tokens !== undefined ? { meta: fpText('filePreview.rules.tokens', { n: file.tokens.toLocaleString(uiLocale()) }) } : {}),
        ...(ruleDraft(file.path) ? { badges: [node('span', 'lair-rules-draft', fpText('filePreview.rules.draft'))] } : {}),
        onOpen: () => { void openRuleFile(page, sessionId, turn, file); },
        more: { label: commonText('common.moreActions') },
      });
      row.querySelector('.pk-name')?.setAttribute('title', file.path);
      setTextRowMenu(row, {
        edit: { label: fpText('filePreview.rules.edit'), run: () => { void openRuleFile(page, sessionId, turn, file, true); },
          ...(ruleLooksEditable(sessionId, file) ? {} : { disabled: fpText('filePreview.rules.editBlocked') }) },
        path: file.path,
      });
      list.append(row);
    }
    nodes.push(list);
  }
  nodes.push(node('p', 'lair-preview-notice', fpText('filePreview.rules.editNote')));
  // Show the auto memory folder Claude reported at request start. Omit for older requests lacking this record.
  if (rules.memoryDir) {
    nodes.push(node('p', 'lair-rules-heading', fpText('filePreview.rules.memoryHeading')));
    const line = node('p', 'lair-rules-note', `${rules.memoryDir} `);
    const open = node('button', 'lair-handoff-open', fpText('filePreview.rules.openMemory'));
    open.type = 'button';
    open.addEventListener('click', () => { void openMemory(sessionId, turn, open); });
    line.append(open);
    nodes.push(line);
  }
  // Omit Lair shared memory delivery history for older requests without records.
  nodes.push(...commonMemoryRulesNodes(sessionId, turn));
  if (turn.context) nodes.push(node('p', 'lair-rules-note', fpText('filePreview.rules.usage', { tokens: turn.context.tokens.toLocaleString(uiLocale()), max: turn.context.max.toLocaleString(uiLocale()), engine })));
  nodes.push(node('p', 'lair-rules-heading', fpText('filePreview.rules.appHeading')));
  // Compare Codex requests against the snapshot's codex version, falling back to the default version.
  const current = turn.execution?.engine === 'codex' ? app.snapshot?.appInstructions.codex ?? app.snapshot?.appInstructions : app.snapshot?.appInstructions;
  // For requests omitting sections compare the complete base version with the current version.
  const same = current?.version === (rules.app.base ?? rules.app.version);
  const line = node('p', 'lair-rules-note', `${fpText('filePreview.rules.appLine', { chars: rules.app.chars.toLocaleString(uiLocale()), version: String(rules.app.version), state: current ? same ? 'same' : 'diff' : 'none' })} `);
  const view = node('button', 'lair-handoff-open', fpText('filePreview.rules.fullView'));
  view.type = 'button';
  view.addEventListener('click', () => { openAppInstructions(view, same ? undefined : fpText('filePreview.rules.changedNote'), rules.app.base === undefined ? undefined : same ? rules.app : { chars: rules.app.chars, omitted: rules.app.omitted }, turn.execution?.engine); });
  line.append(view);
  nodes.push(line);
  return nodes;
    },
  };
  showTextList(page);
}

// Switch lists and details in one panel. Callers pass list values via page. Replace only the body here.

/** One list page within a text viewer. Call paint again on return from details. */
export interface TextListPage {
  ticket: number; title: string; context: PreviewContext; meta: TextMeta;
  /** Render the list body synchronously from current values */
  paint(): HTMLElement[];
  /** Refresh once on return from details. Return true on change. If current() is false after response, leave values untouched and return false */
  reload?(current: () => boolean): Promise<boolean>;
  /** Notice after saving or forgetting, read by paint */
  status?: string;
  /** Scroll position and row key captured on leaving for details */
  spot?: { top: number; key?: string };
}

/** Increment this panel's page ID on every list or detail transition to discard late reads. */
let pageSeq = 0;
/** Current page ID for detecting navigation before a late response. */
export function textScreen(): number { return pageSeq; }
/** Route back from details to the list with optional status notice. Absent on the list. */
let detailBack: ((status?: string) => void) | undefined;

const bodyOf = () => el('file-preview-content').closest<HTMLElement>('.file-panel-body');

/** Restore focus to the keyed row's open control, search field, first row or close button in order so missing rows never leave focus on body. */
export function focusListSpot(key?: string): void {
  const content = el('file-preview-content');
  const target = (key ? content.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] .pk-main`) : null)
    ?? content.querySelector<HTMLElement>('.fl-search') ?? content.querySelector<HTMLElement>('.pk-main') ?? el('file-panel-close');
  target.focus({ preventScroll: true });
}

/** If replacing details drops focus to body, move it to the back row because Escape outside the panel stops the request. Preserve other focus. */
function restoreDetailFocus(): void {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  el('file-preview-content').querySelector<HTMLElement>(':scope > .pk-back')?.focus({ preventScroll: true });
}

/** Render the list. On back restore title, scroll and focus. beginTextPanel already set the initial title. */
export function showTextList(page: TextListPage, opts: { back?: boolean } = {}): void {
  if (!textPanelCurrent(page.ticket)) return;
  pageSeq++;
  activeRule = null;
  shownRule = null;
  shownEdit = null;
  detailBack = undefined;
  ruleStale = false;
  setTextBack(undefined);
  preview.context = page.context;
  if (opts.back) showTextTitle(page.title);
  setTextMeta(page.meta);
  const content = el('file-preview-content');
  content.classList.remove('has-rule-editor');
  closeContextMenuIn(content);
  content.replaceChildren(...page.paint());
  if (opts.back) {
    const body = bodyOf();
    if (body && page.spot) body.scrollTop = page.spot.top;
    focusListSpot(page.spot?.key);
    page.spot = undefined;
    if (page.reload) {
      const seq = pageSeq;
      const current = () => seq === pageSeq && textPanelCurrent(page.ticket);
      void page.reload(current).then(changed => { if (changed && current()) repaintTextList(page); }).catch(() => { /* Keep the displayed list if reloading fails */ });
    }
  }
  scheduleRender();
}

/** Refresh list values without incrementing page ID. Restore scroll and internal focus while preserving external focus. */
export function repaintTextList(page: TextListPage): void {
  if (!textPanelCurrent(page.ticket) || detailBack) return;
  const content = el('file-preview-content');
  const body = bodyOf();
  const top = body?.scrollTop ?? 0;
  const active = document.activeElement;
  let focus: { key?: string; search?: boolean; start: number | null; end: number | null } | undefined;
  if (active instanceof HTMLElement && content.contains(active)) {
    const typed = active instanceof HTMLInputElement;
    focus = { start: typed ? active.selectionStart : null, end: typed ? active.selectionEnd : null };
    if (active.classList.contains('fl-search')) focus.search = true;
    else focus.key = active.closest<HTMLElement>('[data-key]')?.dataset.key;
  }
  closeContextMenuIn(content);
  content.replaceChildren(...page.paint());
  if (body) body.scrollTop = top;
  if (!focus) return;
  const input = focus.search ? content.querySelector<HTMLInputElement>('.fl-search') : null;
  if (input) {
    input.focus({ preventScroll: true });
    if (focus.start !== null && focus.end !== null) { try { input.setSelectionRange(focus.start, focus.end); } catch { /* Focus remains even if selection restoration fails */ } }
    return;
  }
  focusListSpot(focus.key);
}

/** Return to the list after successfully forgetting auto memory. Show status above the list. */
export function leaveTextDetail(status?: string): void { detailBack?.(status); }

// Use only cached row actions. Build menus without IPC or disk access.

export interface TextRowMenu {
  edit?: { label: string; run: () => void; disabled?: string };
  path: string;
  forget?: { label: string; run: () => void };
}
const textRowMenus = new WeakMap<Element, TextRowMenu>();
export function setTextRowMenu(row: Element, menu: TextRowMenu): void { textRowMenus.set(row, menu); }

/** Shared text row menu offers edit, copy path and forget. The menu supplies copy to avoid UI import cycles. */
export function textRowMenuGroups(row: Element, copy: (text: string) => void): MenuGroup[] | null {
  const entry = textRowMenus.get(row);
  if (!entry) return null;
  const groups: MenuGroup[] = [];
  if (entry.edit) groups.push([{ label: entry.edit.label, icon: 'pencil-simple', run: entry.edit.run, ...(entry.edit.disabled ? { disabled: entry.edit.disabled } : {}) }]);
  groups.push([{ label: fpText('filePreview.path.copyAction'), icon: 'copy', run: () => copy(entry.path) }]);
  if (entry.forget) groups.push([{ label: entry.forget.label, icon: 'trash', danger: true, run: entry.forget.run }]);
  return groups;
}

/** Track unsaved rule edits by actual file with initial version and content. */
interface RuleDraft { path: string; realPath: string; text: string; version: string; baseText: string }
const ruleDrafts = new Map<string, RuleDraft>();
/** Content before the latest save. Restore only while the saved version is unchanged. */
const ruleUndo = new Map<string, { before: string; version: string }>();

/** Unsaved rule filenames that block quit preparation */
export function unsavedRuleFiles(): string[] { return [...ruleDrafts.values()].map(draft => basename(draft.path)); }
function ruleDraft(path: string): RuleDraft | undefined { return [...ruleDrafts.values()].find(draft => draft.path === path || draft.realPath === path); }
/** Used to mark unsaved memory rows and discard edits to forgotten files. */
export function hasRuleDraft(path: string): boolean { return Boolean(ruleDraft(path)); }
export function dropRuleDraft(path: string): void { ruleDrafts.delete(path); ruleUndo.delete(path); }

/**
 * Check this window for unsaved text at project path rel, including all descendants for dir.
 * Check editor drafts, live editor changes and rule and instruction file drafts.
 * Return names of rel paths with blocking text, or an empty map.
 */
export async function unsavedUnder(folder: string, targets: { rel: string; dir?: boolean }[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const held: { path: string; name: string }[] = [
    ...unsavedEditPaths().map(path => ({ path, name: basename(path) })),
    ...[...ruleDrafts.values()].flatMap(draft => [{ path: draft.path, name: basename(draft.path) }, { path: draft.realPath, name: basename(draft.path) }]),
  ];
  for (const { rel, dir } of targets) {
    const abs = joinFolder(folder, rel);
    const hit = held.find(item => item.path && pathWithin(item.path, abs, Boolean(dir)));
    if (hit) found.set(rel, hit.name);
  }
  return found;
}

/** Offer Edit only for apparent project and personal rules inside the workspace. The backend makes the final decision. */
function ruleLooksEditable(sessionId: string, file: RuleFile): boolean {
  if (file.kind !== 'project' && file.kind !== 'local') return false;
  const root = app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath;
  if (!root) return false;
  const sep = window.lair.hostPlatform === 'win32' ? '\\' : '/';
  return file.path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Shared editable file interface for rules and auto memory. The backend checks boundaries and versions for read and write.
 * back names the list for the back row. actions supplies extra viewer buttons.
 */
export interface EditSpec {
  engine: string;
  back: string;
  read(): Promise<RuleFileView>;
  write(version: string, text: string): Promise<RuleFileSave>;
  actions?(view: RuleFileView): HTMLElement[];
  /** Editor guidance. Functions use current file state, such as prompting to create a missing file. */
  editNotice?: string | ((view: RuleFileView) => string);
  /** Reason editing is available in the viewer path bar */
  editableLabel?: string;
  /** Path bar chip text, defaulting to rule information */
  infoChip?: string;
  /** Check editing eligibility here on open and immediately before saving. Default to true if absent. */
  canEdit?(): boolean;
}
interface RuleContext extends EditSpec { ticket: number; seq: number; leave(): void }
export const ruleCurrent = (rule: RuleContext) => textPanelCurrent(rule.ticket) && rule.seq === pageSeq;
export const ruleMayEdit = (rule: RuleContext) => rule.canEdit?.() ?? true;
/** Open instruction or rule file page. Resync editing state on role changes. */
export let activeRule: { rule: RuleContext; editing: boolean } | null = null;
/** Displayed instruction or rule file and contents for comparison on window return. Null during editing or saving. */
let shownRule: { rule: RuleContext; view: RuleFileView } | null = null;
let ruleRecheckBusy = false;

const sameRuleView = (a: RuleFileView, b: RuleFileView) => a.path === b.path && a.realPath === b.realPath && a.size === b.size && a.text === b.text
  && a.notice === b.notice && a.version === b.version && a.editable === b.editable && a.lock === b.lock;

/**
 * Reread visible instruction or memory files on window return without calling open functions that clear drafts.
 * Require the same visible page before request and application, without editing, saving, drafts or focus inside text. Leave identical content unchanged.
 */
function recheckRuleView() {
  const shown = shownRule;
  if (!shown || ruleRecheckBusy) return;
  const stillShown = () => shownRule === shown && app.panel === 'file' && !app.backendUnavailable && !app.restarting && activeRule?.rule === shown.rule && !activeRule.editing
    && ruleCurrent(shown.rule) && !ruleDrafts.has(shown.view.realPath) && !el('file-preview-content').contains(document.activeElement);
  if (!stillShown()) return;
  ruleRecheckBusy = true;
  void shown.rule.read().then(fresh => {
    if (!stillShown() || sameRuleView(shown.view, fresh)) return;
    const body = el('file-preview-content').closest<HTMLElement>('.file-panel-body');
    const top = body?.scrollTop ?? 0;
    showRuleFile(shown.rule, fresh);
    if (body) body.scrollTop = top;
    scheduleRender();
  }).catch(() => { /* Keep the displayed content if reloading fails */ }).finally(() => {
    ruleRecheckBusy = false;
    // Process changes skipped by flushRuleStale during this read once more after completion.
    if (ruleStale) void flushRuleStale();
  });
}
/** Track initial loading per page before active file registration so rapid switches within a panel work. Flag changes during loading for one reread afterward. */
let openingRule: RuleContext | null = null;
/** When the stamp changes while editing instructions or memory, fill only the conflict slot and leave the text box intact. */
let shownEdit: { rule: RuleContext; baseVersion: string; slot: HTMLElement; input: HTMLTextAreaElement; showConflict(fresh: RuleFileView): void } | null = null;
/** Observed rule stamp change awaiting application. Retry once after blocking reads or focus clear. */
let ruleStale = false;

/** Called by src/renderer/rules-stamp.ts on rule stamp changes. Read only with a visible instruction or memory file page. */
function ruleStampChanged() {
  if (openingRule && ruleCurrent(openingRule)) { ruleStale = true; return; }
  const active = activeRule;
  if (!active || app.panel !== 'file' || !ruleCurrent(active.rule)) { ruleStale = false; return; }
  ruleStale = true;
  void flushRuleStale();
}

/**
 * Reread visible instruction or memory files after stamp changes. Refresh changed views under recheckRuleView conditions (no drafts or focus).
 * During editing show only the conflict box for version differences from edit start. Preserve text, selection and scroll.
 */
async function flushRuleStale() {
  if (!ruleStale || ruleRecheckBusy) return;
  const active = activeRule;
  if (!active || app.panel !== 'file' || app.backendUnavailable || app.restarting || !ruleCurrent(active.rule)) { ruleStale = false; return; }
  const rule = active.rule;
  const edit = active.editing ? shownEdit : null;
  const shown = active.editing ? null : shownRule;
  if (edit ? edit.rule !== rule : !shown || shown.rule !== rule) return;
  // Skip reads while saving. Keep the flag and retry in saveRuleFile finally.
  if (edit?.input.readOnly) return;
  const viewingBlocked = () => Boolean(shown) && (ruleDrafts.has(shown!.view.realPath) || el('file-preview-content').contains(document.activeElement));
  if (viewingBlocked()) return;
  ruleStale = false;
  ruleRecheckBusy = true;
  try {
    const fresh = await rule.read();
    if (!ruleCurrent(rule) || activeRule !== active || app.panel !== 'file') return;
    if (edit) {
      // Discard on page change or save start (read-only text box). Restore the flag to reread after saving.
      if (shownEdit !== edit || edit.input.readOnly) { ruleStale = true; return; }
      if (fresh.version !== edit.baseVersion) edit.showConflict(fresh);
      return;
    }
    if (shownRule !== shown || active.editing) { ruleStale = true; return; }
    if (viewingBlocked()) { ruleStale = true; return; }
    if (sameRuleView(shown!.view, fresh)) return;
    const body = el('file-preview-content').closest<HTMLElement>('.file-panel-body');
    const top = body?.scrollTop ?? 0;
    showRuleFile(rule, fresh);
    if (body) body.scrollTop = top;
    scheduleRender();
  } catch {
    // Viewed file became unreadable after deletion or relocation. Keep edits and show a single notice.
    if (ruleCurrent(rule) && activeRule === active) {
      if (edit && shownEdit === edit) edit.slot.replaceChildren(node('p', 'lair-inline-error', fpText('filePreview.rule.goneWatching')));
      else if (shown && shownRule === shown && !active.editing) showRuleFile(rule, shown.view, fpText('filePreview.rule.goneWatching'));
    }
  } finally {
    ruleRecheckBusy = false;
    if (ruleStale) void flushRuleStale();
  }
}

/** Register once for app lifetime on first text view open. During module loading circular imports leave the registry unavailable. */
let returnRelease: (() => void) | null = null;
function watchReturn() {
  if (returnRelease) return;
  const releases = [addReturnRecheck(recheckRuleView), onRulesStamp(ruleStampChanged)];
  // Retry focus-blocked updates once focus leaves the text viewer. returnRelease handles cleanup.
  const content = el('file-preview-content');
  const focusLeft = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && content.contains(event.relatedTarget)) return;
    if (ruleStale) void flushRuleStale();
  };
  content.addEventListener('focusout', focusLeft);
  returnRelease = () => { content.removeEventListener('focusout', focusLeft); for (const release of releases) release(); returnRelease = null; };
}

function ruleButton(label: string, primary = false): HTMLButtonElement {
  const button = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'}`, label) as HTMLButtonElement;
  button.type = 'button';
  return button;
}

/** Back row with list name above details. Return to the list while keeping ruleDrafts during editing. */
function ruleBack(rule: RuleContext): HTMLElement { return panelBack(rule.back, rule.leave); }

/** Rule path bar includes copyable breadcrumbs, size and editability at right and popup path text. The header icon opens editing when allowed in view mode. */
function ruleMeta(rule: RuleContext, view: RuleFileView, withEdit = false): TextMeta {
  const size = fpText('filePreview.bytes', { n: view.size.toLocaleString(uiLocale()) });
  const state = `${size} · ${view.editable ? rule.editableLabel ?? fpText('filePreview.rule.editableDefault') : fpText('filePreview.rule.readOnly')}`;
  // Keep only size at right since long editing reasons crowd out filenames. Put full details in the popup.
  return { path: view.path, status: size, statusTitle: state, chip: rule.infoChip ?? fpText('filePreview.info.rules'),
    lines: [`${view.path}${view.realPath !== view.path ? fpText('filePreview.rule.linkTo', { path: view.realPath }) : ''}\n${state}`],
    ...(withEdit ? { action: { icon: 'pencil-simple', label: fpText('filePreview.rules.edit'), run: () => editRuleFile(rule, view) } } : {}) };
}

/**
 * Open an editable file within the list panel without beginTextPanel. Enter editing directly for edit and resume unsaved work.
 * Preserve preview.opener for focus restoration on close. key identifies the list row to refocus on return.
 */
export async function openEditable(page: TextListPage, key: string, title: string, context: PreviewContext, spec: EditSpec, edit = false, loading = fpText('filePreview.loadingFile')) {
  if (app.backendUnavailable || app.restarting || !textPanelCurrent(page.ticket)) return;
  // Capture scroll and row only on leaving the list. Keep original values when reopening details after a failed forget.
  if (!detailBack) page.spot = { top: bodyOf()?.scrollTop ?? 0, key };
  const seq = ++pageSeq;
  activeRule = null;
  shownRule = null;
  shownEdit = null;
  ruleStale = false;
  delete page.status;
  preview.context = context;
  showTextTitle(title);
  setTextMeta();
  const leave = (status?: string) => {
    if (status !== undefined) page.status = status;
    showTextList(page, { back: true });
  };
  const rule: RuleContext = { ...spec, ticket: page.ticket, seq, leave: () => leave() };
  detailBack = leave;
  // While editing, Escape leaves the text box and draft intact and keeps the route available.
  setTextBack(() => { if (activeRule?.rule === rule && activeRule.editing) return; leave(); });
  const content = el('file-preview-content');
  content.classList.remove('has-rule-editor');
  closeContextMenuIn(content);
  const back = ruleBack(rule);
  content.replaceChildren(back, node('p', 'lair-preview-notice', loading));
  back.focus({ preventScroll: true });
  scheduleRender();
  openingRule = rule;
  try {
    const view = await rule.read();
    if (!ruleCurrent(rule)) return;
    activeRule = { rule, editing: false };
    const mayEdit = view.editable && ruleMayEdit(rule);
    const draft = mayEdit ? ruleDrafts.get(view.realPath) : undefined;
    if (draft || (edit && mayEdit)) editRuleFile(rule, view, draft);
    else showRuleFile(rule, view);
  } catch (reason) {
    if (ruleCurrent(rule)) {
      el('file-preview-content').replaceChildren(ruleBack(rule), node('p', 'lair-inline-error', fpText('filePreview.rule.openFailed', { reason: messageOf(reason) })));
      restoreDetailFocus();
    }
  } finally {
    if (openingRule === rule) openingRule = null;
    scheduleRender();
    // If a change arrived during opening, reread once now that the active file is registered.
    if (ruleStale) void flushRuleStale();
  }
}

/**
 * Open only applied rule paths reported by the engine for that request, as verified by the backend. Project and personal rules inside the workspace are editable.
 * Enter editing directly for edit and resume any unsaved work.
 */
async function openRuleFile(page: TextListPage, sessionId: string, turn: Turn, file: RuleFile, edit = false) {
  const engine = engineName(turn.execution?.engine ?? 'codex');
  await openEditable(page, file.path, basename(file.path), { sessionId, turnId: turn.id, jumpKind: 'attachment', sourceLabel: fpText('filePreview.rule.source', { kind: ruleKindLabel(file.kind), engine }),
    prompt: turn.prompt }, {
    engine,
    back: fpText('filePreview.rules.title'),
    read: () => window.lair.readRuleFile(sessionId, turn.id, file.path),
    write: (version, text) => window.lair.writeRuleFile(sessionId, turn.id, file.path, version, text),
    // Edit the auto memory index (MEMORY.md) in the memory panel.
    actions: () => {
      if (file.kind !== 'memory' || !turn.rules?.memoryDir) return [];
      const open = ruleButton(fpText('filePreview.rules.openMemory'));
      open.addEventListener('click', () => { void openMemory(sessionId, turn, open); });
      return [open];
    },
  }, edit, fpText('filePreview.rule.loading'));
}

/** Rule file viewer. status reports saves and reversions. */
function showRuleFile(rule: RuleContext, view: RuleFileView, status?: string) {
  const nodes: HTMLElement[] = [ruleBack(rule)];
  if (view.notice) nodes.push(node('p', 'lair-preview-notice', wireLocal(view.noticeI18n, view.notice)));
  if (view.lock) nodes.push(node('p', 'lair-preview-notice', wireLocal(view.lockI18n, view.lock)));
  if (status) nodes.push(node('p', 'lair-rule-status', status));
  const actions = node('div', 'lair-rule-actions');
  if (activeRule?.rule === rule) activeRule.editing = false;
  shownRule = { rule, view };
  shownEdit = null;
  const canEdit = view.editable && ruleMayEdit(rule);
  setTextMeta(ruleMeta(rule, view, canEdit));
  if (canEdit) {
    // Edit from the header icon. Keep only undo in the body.
    const undo = ruleUndo.get(view.realPath);
    if (undo && undo.version === view.version) {
      const back = ruleButton(fpText('filePreview.rule.undo'));
      back.addEventListener('click', () => { void undoRuleSave(rule, view, back); });
      actions.append(back);
    }
  }
  actions.append(...(rule.actions?.(view) ?? []));
  if (actions.childElementCount) nodes.push(actions);
  if (view.text !== undefined) nodes.push(node('pre', 'lair-preview-text', view.text));
  el('file-preview-content').replaceChildren(...nodes);
  restoreDetailFocus();
}

/**
 * Edit raw rule text in a text box. Cache per-file changes on every keystroke so opening other panel content preserves them.
 * stale holds a file changed since edit start after a save conflict or changes to a resumed draft's source.
 */
function editRuleFile(rule: RuleContext, view: RuleFileView, draft?: RuleDraft, conflict?: RuleFileView) {
  if (!ruleMayEdit(rule)) { showRuleFile(rule, view); return; }
  if (activeRule?.rule === rule) activeRule.editing = true;
  shownRule = null;
  const baseVersion = draft?.version ?? view.version!;
  const baseText = draft?.baseText ?? view.text!;
  const original = baseText.replace(/\r\n?/g, '\n');
  const stale = conflict ?? (draft && draft.version !== view.version ? view : undefined);
  const input = node('textarea', 'lair-rule-editor') as HTMLTextAreaElement;
  input.spellcheck = false;
  input.value = draft?.text ?? baseText;
  input.setAttribute('aria-label', fpText('filePreview.rules.editAria', { name: basename(view.path) }));
  const save = ruleButton(commonText('common.save'), true);
  const cancel = ruleButton(commonText('common.cancel'));
  const dirtyMark = node('span', 'lair-rule-dirty', fpText('filePreview.rule.dirtyMark'));
  const status = node('p', 'lair-rule-status');
  const sync = () => {
    const dirty = input.value !== original;
    save.disabled = !dirty;
    dirtyMark.hidden = !dirty;
    if (dirty) ruleDrafts.set(view.realPath, { path: view.path, realPath: view.realPath, text: input.value, version: baseVersion, baseText });
    else ruleDrafts.delete(view.realPath);
  };
  input.addEventListener('input', sync);
  save.addEventListener('click', () => { void saveRuleFile(rule, view, { version: baseVersion, text: baseText }, input, [save, cancel], status, sync); });
  cancel.addEventListener('click', () => {
    void (async () => {
      if (input.value !== original && !await confirmDialog({ title: fpText('filePreview.rule.discardTitle'), body: fpText('filePreview.rule.discardBody'),
        confirmLabel: commonText('common.discard'), danger: true })) return;
      ruleDrafts.delete(view.realPath);
      if (ruleCurrent(rule)) await reloadRuleFile(rule);
    })();
  });
  setTextMeta(ruleMeta(rule, view));
  const nodes: HTMLElement[] = [ruleBack(rule)];
  const editNotice = typeof rule.editNotice === 'function' ? rule.editNotice(view) : rule.editNotice;
  if (editNotice) nodes.push(node('p', 'lair-preview-notice', editNotice));
  if (draft && !stale) nodes.push(node('p', 'lair-preview-notice', fpText('filePreview.rule.continueDraft')));
  // Sections copied from earlier versions now belong to this file too.
  if (/<!--\s*lair:rules:start/.test(baseText)) nodes.push(node('p', 'lair-preview-notice', fpText('filePreview.rule.commonZone')));
  // Fill the conflict slot on render for save conflicts or changes since a resumed draft. On stamp changes during editing update only this slot.
  const slot = node('div', 'lair-rule-conflict-slot');
  const conflictBox = (fresh: RuleFileView, text: string) => ruleConflictBox(rule, view, fresh, text, input, save, cancel, status, sync);
  if (stale) slot.append(conflictBox(stale, fpText(conflict ? 'filePreview.rule.changedOpened' : 'filePreview.rule.changedSaved')));
  nodes.push(slot);
  shownEdit = { rule, baseVersion, slot, input, showConflict: fresh => slot.replaceChildren(conflictBox(fresh, fpText('filePreview.rule.changedOpened'))) };
  // Match the memory editor by placing unsaved status, Cancel and Save below the text box.
  const bar = node('div', 'lair-rule-editbar');
  bar.append(status, dirtyMark, cancel, save);
  nodes.push(input, bar);
  el('file-preview-content').replaceChildren(...nodes);
  // Set the marker immediately on attachment. The wirePanels observer syncs changes from other paths.
  el('file-preview-content').classList.add('has-rule-editor');
  sync();
  input.focus();
}

/** Confirm both conflict options, reloading the current file and discarding edits or overwriting with local edits against the current version. fresh is the current file. */
function ruleConflictBox(rule: RuleContext, view: RuleFileView, fresh: RuleFileView, text: string, input: HTMLTextAreaElement, save: HTMLButtonElement,
  cancel: HTMLButtonElement, status: HTMLElement, sync: () => void): HTMLElement {
  const box = node('div', 'lair-rule-conflict');
  box.append(node('p', '', text));
  const reload = ruleButton(fpText('filePreview.rule.reload'));
  reload.addEventListener('click', () => {
    void (async () => {
      if (!await confirmDialog({ title: fpText('filePreview.rule.reloadTitle'), body: fpText('filePreview.rule.reloadBody'), confirmLabel: fpText('filePreview.rule.reloadConfirm'), danger: true })) return;
      ruleDrafts.delete(view.realPath);
      if (ruleCurrent(rule)) await reloadRuleFile(rule);
    })();
  });
  const overwrite = ruleButton(fpText('filePreview.rule.overwrite'));
  overwrite.addEventListener('click', () => {
    void (async () => {
      if (!await confirmDialog({ title: fpText('filePreview.rule.overwriteTitle'), body: fpText('filePreview.rule.overwriteBody'), confirmLabel: fpText('filePreview.rule.overwriteConfirm'), danger: true })) return;
      if (ruleCurrent(rule)) await saveRuleFile(rule, view, { version: fresh.version!, text: fresh.text! }, input, [save, cancel, reload, overwrite], status, sync);
    })();
  });
  const actions = node('div', 'lair-rule-actions');
  actions.append(reload, overwrite);
  box.append(actions);
  return box;
}

/** Save edits only if the version matches. Show conflicts without writing otherwise. */
async function saveRuleFile(rule: RuleContext, view: RuleFileView, base: { version: string; text: string }, input: HTMLTextAreaElement,
  buttons: HTMLButtonElement[], status: HTMLElement, sync: () => void) {
  if (app.backendUnavailable || app.restarting) return;
  if (!ruleMayEdit(rule)) { toast(fpText('filePreview.rule.cantEdit')); await reloadRuleFile(rule); return; }
  const text = input.value;
  // Preserve drafts typed after reopening the same file while awaiting a response. Each keystroke creates a new draft object.
  const sent = ruleDrafts.get(view.realPath);
  for (const button of buttons) button.disabled = true;
  input.readOnly = true;
  status.textContent = fpText('filePreview.rule.saving');
  status.classList.remove('is-error');
  try {
    const result = await rule.write(base.version, text);
    if (result.kind === 'saved') {
      if (ruleDrafts.get(view.realPath) === sent) ruleDrafts.delete(view.realPath);
      if (result.view.version) ruleUndo.set(view.realPath, { before: base.text, version: result.view.version });
      if (ruleCurrent(rule)) showRuleFile(rule, result.view, fpText('filePreview.rule.saved', { engine: rule.engine }));
      return;
    }
    const draft = { path: view.path, realPath: view.realPath, text, version: base.version, baseText: base.text };
    if (ruleDrafts.get(view.realPath) === sent) ruleDrafts.set(view.realPath, draft);
    if (ruleCurrent(rule)) editRuleFile(rule, view, draft, result.view);
  } catch (reason) {
    if (!ruleCurrent(rule)) return;
    input.readOnly = false;
    for (const button of buttons) button.disabled = false;
    sync();
    status.textContent = fpText('filePreview.rule.saveFailed', { reason: messageOf(reason) });
    status.classList.add('is-error');
  } finally {
    scheduleRender();
    // Retry reads discarded during saving after either success or failure.
    if (ruleStale) void flushRuleStale();
  }
}

/** Reread in the same panel and return to viewing. Discard success and failure if the page changed during reading, including entering edit mode. */
export async function reloadRuleFile(rule: RuleContext, status?: string) {
  const screen = shownEdit ?? shownRule;
  try {
    const view = await rule.read();
    if (ruleCurrent(rule) && (shownEdit ?? shownRule) === screen) showRuleFile(rule, view, status);
  } catch (reason) {
    if (ruleCurrent(rule) && (shownEdit ?? shownRule) === screen) {
      el('file-preview-content').replaceChildren(ruleBack(rule), node('p', 'lair-inline-error', fpText('filePreview.rule.rereadFailed', { reason: messageOf(reason) })));
      restoreDetailFocus();
    }
  } finally { scheduleRender(); }
}

/** Restore pre-save contents only while the saved version remains unchanged. */
async function undoRuleSave(rule: RuleContext, view: RuleFileView, button: HTMLButtonElement) {
  const undo = ruleUndo.get(view.realPath);
  if (!undo || app.backendUnavailable || app.restarting) return;
  if (!ruleMayEdit(rule)) { toast(fpText('filePreview.rule.cantEdit')); return; }
  button.disabled = true;
  // Suspend rereads during undo. Restore tracking on failure because the view remains unchanged.
  const held = shownRule;
  shownRule = null;
  try {
    const result = await rule.write(undo.version, undo.before);
    ruleUndo.delete(view.realPath);
    if (ruleCurrent(rule)) showRuleFile(rule, result.view, fpText(result.kind === 'saved' ? 'filePreview.rule.undone' : 'filePreview.rule.undoSkipped'));
  } catch (reason) {
    if (!ruleCurrent(rule)) return;
    if (!shownRule) shownRule = held;
    button.disabled = false;
    toast(fpText('filePreview.rule.undoFailed', { reason: messageOf(reason) }));
  } finally { scheduleRender(); }
}

/**
 * Read-only full instructions appended to every request. Show the exact text bundled with this build.
 * sent identifies omitted memory or web sections. Omit them from the body too. For a matching current version with version present, show that request's version and character count in the header.
 */
export function openAppInstructions(opener: HTMLElement, note?: string, sent?: { version?: string; chars?: number; omitted?: readonly ('memory' | 'web')[] }, engine?: EngineId) {
  if (app.backendUnavailable || app.restarting) return;
  beginTextPanel(fpText('filePreview.app.title'), { sourceLabel: fpText('filePreview.app.source') }, opener);
  const current = app.snapshot?.appInstructions;
  // Use the instruction language for new conversations independently of UI language.
  const language = current?.language ?? 'ko';
  // Pass app feature availability so displayed instructions match actual ones. Reopen to reflect changes made while open.
  const appActionsOn = app.snapshot?.appActionsEnabled !== false;
  const omitted = sent?.omitted;
  const head = sent?.version !== undefined && sent.chars !== undefined ? { version: sent.version, chars: sent.chars }
    : engine === 'codex' ? app.snapshot?.appInstructions.codex ?? current : current;
  // Split app-generated headings for display only. With two lines use the first for facts. Keep a single line only in the info popup.
  const pathLines = fpText('filePreview.app.pathLine', head ? { version: String(head.version), chars: head.chars.toLocaleString(uiLocale()) } : {}).split('\n');
  setTextMeta({
    ...(pathLines.length > 1 ? { parts: [pathLines[0]] } : {}),
    lines: pathLines.length > 1 ? pathLines.slice(1) : pathLines,
    notices: [note, omitted?.length ? fpText('filePreview.rules.omittedNote', { memory: omitted.includes('memory'), web: omitted.includes('web') }) : '', fpText('filePreview.app.notice')].filter((line): line is string => Boolean(line)),
    chip: fpText('filePreview.info.instructions'),
  });
  const sections = { appActions: appActionsOn, memory: !omitted?.includes('memory'), web: !omitted?.includes('web'), engine };
  // Tool-free runs received the full version. Show it when the recorded character count matches.
  const guides = sent?.chars !== appInstructions(language, { ...sections, guides: false }).length;
  el('file-preview-content').replaceChildren(
    node('pre', 'lair-preview-text', appInstructions(language, { ...sections, guides })),
    // Send the answer language name in each request's app context line outside instructions. Never regenerate previously sent handoff or delegation text.
    node('p', 'lair-preview-notice', appInstructionsViewNote(uiLanguage())),
    // Tool names, one-line descriptions and disabled states supplied to AI by the app.
    ...appToolsBlock(appActionsOn));
  scheduleRender();
}
