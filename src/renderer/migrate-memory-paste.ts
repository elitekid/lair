// App memory tab on the migration settings page.
// Paste memory prompted from apps such as ChatGPT, Claude or Gemini, split into candidates and select imports in migrate-memory-list.ts.
// Keep the paste section when expanding the tab to app exports.
// Avoid importing migrate-view.ts to prevent cycles. Caller provides request, copy and lock functions via deps.
// Insert text via textContent (node) or value. Treat pasted content only as data, never execute instructions. Create no timers or subscriptions.
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import type { MemoryPasteApp, MigrateMemoryApplyItem, MigrateMemoryApplyResult, MigrateMemoryPasteView, MigrateRequest } from '../shared/requests/migrate.js';
import { MEMORY_PASTE_APPS, MIGRATE_RUN_LIMITS } from '../shared/requests/migrate.js';
import { createMemoryList, memoryAppName, type MemoryList } from './migrate-memory-list.js';
import { messageOf, node } from './util.js';

export interface PasteDeps {
  ask(request: MigrateRequest): Promise<unknown>;
  copy(text: string): void;
  /** Lock connected windows under the same conditions as settings. */
  locked(): boolean;
}

export interface PastePane {
  el: HTMLElement;
  /** Refresh labels only on locale or lock changes. Preserve input and app selection. */
  sync(): void;
  /** Discard late replies and clear input and candidates on leaving the page. */
  clear(): void;
}

const fmt = (n: number): string => n.toLocaleString(uiLocale());
const LIMIT = MIGRATE_RUN_LIMITS.memoryPaste;

function actionButton(label: string, primary = false): HTMLButtonElement {
  const el = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'} mg-btn`, label);
  el.type = 'button';
  return el;
}

/** A card row with a name and optional controls on the right. */
function cardRow(className: string, side?: HTMLElement): { row: HTMLElement; name: HTMLElement } {
  const row = node('div', `sp-row ${className}`);
  const label = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  label.append(name);
  row.append(label);
  if (side) {
    const box = node('div', 'cv-side');
    box.append(side);
    row.append(box);
  }
  return { row, name };
}

export function createMemoryPastePane(deps: PasteDeps): PastePane {
  const el = node('div', 'mg-mem-paste');
  el.dataset.mgMemPaste = '';

  // Build once and update text only.
  const section = node('section', 'cv-section');
  const sectionHead = node('div', 'cv-section-head');
  const title = node('h3');
  sectionHead.append(title);
  const appSelect = node('select', 'mg-mem-appselect');
  appSelect.dataset.mgMemApp = '';
  const appRow = cardRow('mg-mem-app', appSelect);
  const copy = actionButton('');
  copy.dataset.mgMemCopy = '';
  const step1 = cardRow('mg-mem-step', copy);
  const promptFold = node('details', 'cv-fold');
  const promptSummary = node('summary', 'sp-row');
  const promptLabel = node('div', 'sp-label');
  const promptName = node('span', 'cv-name');
  promptLabel.append(promptName);
  const chev = node('span', 'cv-chev');
  chev.setAttribute('aria-hidden', 'true');
  promptSummary.append(promptLabel, chev);
  const promptBody = node('div', 'cv-fold-body');
  const prompt = node('pre', 'mg-mem-prompt');
  prompt.dataset.mgMemPrompt = '';
  prompt.tabIndex = 0;
  promptBody.append(prompt);
  promptFold.append(promptSummary, promptBody);
  const step2 = cardRow('mg-mem-step');
  const area = node('textarea', 'lair-rule-editor mg-mem-paste-area');
  area.dataset.mgMemText = '';
  area.rows = 8;
  area.spellcheck = false;
  const info = node('div', 'mg-mem-pastebar');
  const counter = node('span', 'mg-mem-counter');
  const split = actionButton('', true);
  split.dataset.mgMemSplit = '';
  info.append(counter, split);
  const over = node('p', 'mg-line is-fail');
  over.setAttribute('role', 'status');
  const lock = node('p', 'cv-note');
  const slot = node('div', 'mg-mem-slot');
  const below = node('div', 'cv-below');
  below.append(area, info, over);
  step2.row.append(below);
  const card = node('div', 'sp-card cv-card');
  card.append(appRow.row, step1.row, promptFold, step2.row);
  section.append(sectionHead, card);
  el.append(section, lock, slot);

  // State
  let app: MemoryPasteApp = 'chatgpt';
  let gen = 0;
  let splitting = false;
  let list: MemoryList | null = null;
  /** Split results with original app and text. Resend identical text on save. */
  let result: { view: MigrateMemoryPasteView; app: MemoryPasteApp; text: string } | null = null;
  let message = '';
  let lastSig = '';

  const textNow = (): string => area.value;
  const overLimit = (): boolean => textNow().length > LIMIT;
  const blank = (): boolean => !textNow().trim();

  function syncControls(): void {
    const tooBig = overLimit();
    counter.textContent = t('migrate.memPaste.chars', { used: fmt(textNow().length), max: fmt(LIMIT) });
    counter.classList.toggle('is-over', tooBig);
    over.textContent = tooBig ? t('migrate.memPaste.over', { max: fmt(LIMIT) }) : '';
    over.hidden = !tooBig;
    const locked = deps.locked();
    lock.textContent = locked ? t('migrate.rules.check.remote') : '';
    lock.hidden = !locked;
    split.textContent = splitting ? t('migrate.memPaste.splitting') : t('migrate.memPaste.split');
    split.disabled = splitting || tooBig || blank() || locked;
    area.disabled = false;
  }

  function dropResult(): void {
    gen++;
    splitting = false;
    list?.dispose();
    list = null;
    result = null;
    message = '';
    slot.replaceChildren();
  }

  function note(text: string, fail = false): HTMLElement {
    return node('p', `mg-line${fail ? ' is-fail' : ''}`, text);
  }

  function renderSlot(): void {
    const parts: HTMLElement[] = [];
    if (message) parts.push(note(message, true));
    if (result) {
      const { view, app: usedApp, text } = result;
      if (view.dropped > 0) parts.push(note(t('migrate.memPaste.dropped', { n: fmt(view.dropped) })));
      if (view.truncated) parts.push(note(t('migrate.memPaste.truncated')));
      if (!view.candidates.length) parts.push(note(t('migrate.memPaste.none')));
      else {
        list?.dispose();
        const mine = gen;
        const made = createMemoryList({
          candidates: view.candidates,
          scopes: view.scopes,
          limits: view.limits,
          ...(view.projectId ? { projectId: view.projectId } : {}),
          apply: async (items: MigrateMemoryApplyItem[]) => await deps.ask({ kind: 'migrate-memory-apply', source: { kind: 'paste', app: usedApp, text }, items }) as MigrateMemoryApplyResult,
          onApplied: () => undefined,
          onGone: () => undefined,
          stale: () => mine !== gen,
        });
        list = made;
        parts.push(note(t('migrate.mem.note')), made.el);
      }
    }
    slot.replaceChildren(...parts);
  }

  async function runSplit(): Promise<void> {
    if (splitting || deps.locked() || overLimit() || blank()) return;
    dropResult();
    const mine = gen;
    const text = textNow();
    const usedApp = app;
    splitting = true;
    syncControls();
    try {
      const view = await deps.ask({ kind: 'migrate-memory-paste', app: usedApp, text }) as MigrateMemoryPasteView;
      if (mine !== gen) return;
      splitting = false;
      result = { view, app: usedApp, text };
    } catch (reason) {
      if (mine !== gen) return;
      splitting = false;
      message = t('migrate.memPaste.fail', { reason: messageOf(reason) });
    }
    syncControls();
    renderSlot();
  }

  /** Refresh static text only. Preserve area.value and selected app. */
  function relabel(): void {
    title.textContent = t('migrate.memPaste.title');
    appRow.name.textContent = t('migrate.memPaste.appLabel');
    appSelect.setAttribute('aria-label', t('migrate.memPaste.appLabel'));
    appSelect.replaceChildren(...MEMORY_PASTE_APPS.map(id => {
      const option = node('option', '', memoryAppName(id));
      option.value = id;
      return option;
    }));
    appSelect.value = app;
    step1.name.textContent = t('migrate.memPaste.step1');
    promptName.textContent = t('migrate.memPaste.view');
    prompt.textContent = t('migrate.memPaste.prompt');
    prompt.setAttribute('aria-label', t('migrate.memPaste.promptAria'));
    copy.textContent = t('migrate.memPaste.copy');
    step2.name.textContent = t('migrate.memPaste.step2');
    area.setAttribute('aria-label', t('migrate.memPaste.pasteAria'));
    syncControls();
  }

  appSelect.addEventListener('change', () => {
    const next = MEMORY_PASTE_APPS.find(id => id === appSelect.value);
    if (!next || next === app) return;
    app = next;
    // Clear split results because the source label changes.
    dropResult();
    syncControls();
  });
  copy.addEventListener('click', () => deps.copy(t('migrate.memPaste.prompt')));
  area.addEventListener('input', () => {
    // Clear candidates on edits to keep visible choices consistent with submitted text.
    if (result || list || message || splitting) dropResult();
    syncControls();
  });
  split.addEventListener('click', () => void runSplit());

  function resig(): string { return `${uiLanguage()}|${deps.locked() ? 1 : 0}`; }

  relabel();
  lastSig = resig();

  return {
    el,
    sync() {
      const sig = resig();
      if (sig === lastSig) return;
      lastSig = sig;
      relabel();
      // On locale changes rebuild only the list from existing split results if present, resetting selection.
      if (result) renderSlot(); else syncControls();
    },
    clear() {
      dropResult();
      area.value = '';
      app = 'chatgpt';
      relabel();
    },
  };
}
