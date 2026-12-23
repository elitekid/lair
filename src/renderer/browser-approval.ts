// Chat and attention lists share this approval card for agents opening external URLs.
// Reuse the approval header, status and buttons. Display the origin and URL from the agent-opened page literally.
import type { BrowserApprovalFill, BrowserOriginScope } from '../shared/browser-origins.js';
import type { Approval } from '../shared/contracts.js';
import { GUEST_FEATURE_HANDOFF_AGENT } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { approvalStatusEl } from './approval-result.js';
import { icon } from './icon-render.js';
import { answeredElsewhere } from './remote-settings.js';
import { formatSize, node } from './util.js';
import { t } from '../shared/i18n/browser.js';
import { chatRefDisplay } from './chat-ref-display.js';

const statusText = (status: Approval['status']): string => t(`browser.approval.status.${status}`);
const scopeLabel = (scope: 'once' | 'project'): string => t(`browser.approval.scope.${scope}`);

export interface BrowserApprovalOptions {
  busy: boolean;
  /** The run ended or is stopping and cannot accept a response. */
  disabled: boolean;
  error?: string;
  respond(decision: 'accept' | 'decline', scope?: BrowserOriginScope): void;
}

/** Two lines with a bold origin and a small truncated URL. */
export function browserOriginLines(approval: Pick<Approval, 'origin' | 'url'>): HTMLElement {
  const box = node('div', 'browser-approval-target');
  const origin = node('strong', 'browser-approval-origin', approval.origin || approval.url || t('browser.approval.originUnreadable'));
  origin.title = approval.origin ?? '';
  box.append(origin);
  if (approval.url) {
    const url = node('span', 'browser-approval-url', approval.url);
    url.title = approval.url;
    box.append(url);
  }
  return box;
}

/** Allow once, always for this project, all sites for this project, or deny. Always show even in allow-all mode. */
export function browserOriginActions(disabled: boolean, respond: BrowserApprovalOptions['respond'], busyText = ''): HTMLElement {
  const actions = node('div', 'lair-approval-actions browser-approval-actions');
  const add = (text: string, className: string, run: () => void) => {
    const button = node('button', className, busyText || text);
    button.type = 'button';
    button.disabled = disabled;
    button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) run(); });
    actions.append(button);
  };
  add(scopeLabel('once'), 'btn btn-primary', () => respond('accept', 'once'));
  add(scopeLabel('project'), 'btn btn-ghost', () => respond('accept', 'project'));
  add(t('browser.approval.decline'), 'btn btn-ghost', () => respond('decline'));
  return actions;
}

export function browserOriginCard(approval: Approval, options: BrowserApprovalOptions): HTMLElement {
  const card = node('section', `lair-approval lair-browser-approval is-${approval.status}`);
  card.dataset.approvalId = approval.id;
  card.setAttribute('aria-label', t('browser.approval.origin.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', t('browser.approval.origin.title')));
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  const scope = approval.status === 'accepted' && (approval.scope === 'once' || approval.scope === 'project') ? scopeLabel(approval.scope) : '';
  head.append(options.busy ? approvalStatusEl('pending', t('browser.approval.busy'), '') : approvalStatusEl(approval.status, statusText(approval.status), [scope, elsewhere ? t('browser.approval.answeredElsewhere', { where: elsewhere }) : ''].filter(Boolean).join(' · ')));
  card.append(head, browserOriginLines(approval));
  const pending = approval.status === 'pending';
  if (pending) card.append(node('p', 'lair-approval-note', t('browser.approval.origin.explain')));
  else if (approval.status === 'expired') card.append(node('p', 'lair-approval-note', t('browser.approval.expiredNote')));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) card.append(browserOriginActions(options.busy || options.disabled, options.respond));
  return card;
}

// Handoff approval maps acceptance to Done, acceptance with handoff 'agent' to AI continuation and denial to Stop. Omit scope.
const handoffStatusText = (approval: Pick<Approval, 'status' | 'handoffNext'>): string =>
  t(approval.status === 'accepted' && approval.handoffNext === 'agent' ? 'browser.approval.handoff.status.agent' : `browser.approval.handoff.status.${approval.status}`);
// Keep the value constant for attention.ts since the UI language stays fixed after startup.
/** Read via a function after language setup to avoid freezing the pre-setup value at module load. */
export const handoffWebNote = (): string => t('browser.approval.handoff.webNote');

/** No browser pane (web or phone), or the connected computer has not advertised remote browser viewing. */
export function handoffUnavailable(): boolean {
  const browser = window.lair.browser;
  if (!browser) return true;
  return !!browser.relay && !hostSupports('remote-browser');
}

/** Always offer AI continuation locally. Require remote capability advertisement because older apps interpret it as Done. */
export const handoffAgentSupported = (): boolean => hostSupports(GUEST_FEATURE_HANDOFF_AGENT);

/** Bold reason and small truncated tab URL. */
export function browserHandoffLines(approval: Pick<Approval, 'reason' | 'url'>): HTMLElement {
  const box = node('div', 'browser-approval-target');
  const shown = chatRefDisplay(approval.reason ?? '');
  const reason = node('strong', 'browser-approval-origin', shown || t('browser.approval.handoff.noReason'));
  reason.title = shown;
  box.append(reason);
  if (approval.url) {
    const url = node('span', 'browser-approval-url', approval.url);
    url.title = approval.url;
    box.append(url);
  }
  return box;
}

/** Done, AI continuation (accept with handoff 'agent') and Stop. Disable on web and explain via title. */
export function browserHandoffActions(disabled: boolean, respond: (decision: 'accept' | 'decline', handoff?: 'agent') => void, busyText = ''): HTMLElement {
  const actions = node('div', 'lair-approval-actions browser-approval-actions');
  const web = handoffUnavailable();
  const add = (text: string, className: string, decision: 'accept' | 'decline', handoff?: 'agent') => {
    const button = node('button', className, busyText || text);
    button.type = 'button';
    button.disabled = disabled || web;
    if (web) button.title = handoffWebNote();
    button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) respond(decision, handoff); });
    actions.append(button);
  };
  add(t('browser.approval.handoff.done'), 'btn btn-primary', 'accept');
  if (handoffAgentSupported()) add(t('browser.approval.handoff.agent'), 'btn btn-ghost', 'accept', 'agent');
  add(t('browser.approval.handoff.stop'), 'btn btn-ghost', 'decline');
  return actions;
}

export interface BrowserHandoffOptions {
  /** Engine name such as Claude. */
  engine: string;
  busy: boolean;
  disabled: boolean;
  error?: string;
  respond(decision: 'accept' | 'decline', handoff?: 'agent'): void;
}

export function browserHandoffCard(approval: Approval, options: BrowserHandoffOptions): HTMLElement {
  const card = node('section', `lair-approval lair-browser-approval is-${approval.status}`);
  card.dataset.approvalId = approval.id;
  card.setAttribute('aria-label', t('browser.approval.handoff.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', t('browser.approval.handoff.title', { engine: options.engine })));
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  // Use text because Done, AI continuation and Stop have different meanings from allow and deny.
  const state = node('span', 'lair-approval-status', options.busy ? t('browser.approval.busy')
    : `${handoffStatusText(approval)}${elsewhere ? ` · ${t('browser.approval.answeredElsewhere', { where: elsewhere })}` : ''}`);
  state.setAttribute('role', 'status');
  head.append(state);
  card.append(head, browserHandoffLines(approval));
  const pending = approval.status === 'pending';
  if (pending && handoffUnavailable()) card.append(node('p', 'lair-approval-note', handoffWebNote()));
  else if (approval.status === 'expired') card.append(node('p', 'lair-approval-note', t('browser.approval.expiredNote')));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) card.append(browserHandoffActions(options.busy || options.disabled, options.respond));
  return card;
}

// Reuse the card for risky actions. Insert page names, text, messages and URLs only via textContent.
// Base UI decisions on risks, op and rect, never backend display copy.

const actionScopeLabel = (scope: BrowserOriginScope): string => (scope === 'once' || scope === 'project' ? t(`browser.approval.action.scope.${scope}`) : '');

/** Offer to skip future prompts for this site only per remember computed when approval opened. Older records default to once. */
export function browserActionRemember(approval: Pick<Approval, 'browserAction'>): boolean {
  return approval.browserAction?.remember === true;
}

const fileSize = (bytes: number): string => formatSize(bytes) || '0B';

/** Cache pre-action screenshots across renders, including failures. Evicting failures led to 65 repeat requests. */
export interface BrowserActionImageRef { sessionId: string; turnId: string }
const shotCache = new Map<string, Promise<string>>();
const SHOT_CACHE_MAX = 8;

function loadActionImage(ref: BrowserActionImageRef, captureId: string): Promise<string> {
  const key = `${ref.sessionId}|${ref.turnId}|${captureId}`;
  let found = shotCache.get(key);
  if (!found) {
    found = window.lair.request({ kind: 'browser-capture', sessionId: ref.sessionId, turnId: ref.turnId, captureId }).then(result => result.dataUrl);
    shotCache.set(key, found);
    void found.catch(() => undefined);
    while (shotCache.size > SHOT_CACHE_MAX) shotCache.delete(shotCache.keys().next().value as string);
  }
  return found;
}

const unit = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** Overlay the target outline on the pre-action screenshot using normalized rect coordinates (0 to 1). Reserve no space while loading or on failure. */
function actionShot(image: NonNullable<NonNullable<Approval['browserAction']>['image']>, rect: NonNullable<Approval['browserAction']>['rect'], ref: BrowserActionImageRef): HTMLElement {
  const figure = node('figure', 'browser-action-shot');
  figure.hidden = true;
  if (image.width > 0 && image.height > 0) figure.style.aspectRatio = `${image.width} / ${image.height}`;
  const picture = node('img', 'browser-action-shot-image');
  picture.alt = t('browser.approval.action.imageAlt');
  picture.draggable = false;
  figure.append(picture);
  if (rect) {
    const x = unit(rect.x);
    const y = unit(rect.y);
    const frame = node('span', 'browser-action-rect');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.left = `${x * 100}%`;
    frame.style.top = `${y * 100}%`;
    frame.style.width = `${Math.min(unit(rect.width), 1 - x) * 100}%`;
    frame.style.height = `${Math.min(unit(rect.height), 1 - y) * 100}%`;
    figure.append(frame);
  }
  void loadActionImage(ref, image.id).then(dataUrl => {
    if (!dataUrl.startsWith('data:image/')) return;
    picture.src = dataUrl;
    figure.hidden = false;
  }, () => undefined);
  return figure;
}

/** One line per field group with localized type, count and section type. Use only contract values. */
function fillSummary(fill: BrowserApprovalFill): string {
  const kinds = fill.kinds.length
    ? fill.kinds.map(kind => t(`browser.profile.kind.${kind}`)).join(' · ')
    : t(fill.part === 'code' ? 'browser.approval.action.fillCode' : 'browser.approval.action.fillLogin');
  // Code counts reflect the largest candidate group. Show only the type since digit count is known only at fill time.
  if (fill.part === 'code') return kinds;
  return fill.section
    ? t('browser.approval.action.fillSummarySection', { kinds, n: fill.count, section: t(`browser.fill.section.${fill.section}`) })
    : t('browser.approval.action.fillSummary', { kinds, n: fill.count });
}

/** Origin, URL, type chips, action, target, destination, outgoing text, dialog message and screenshot. Empty if truncation removed browserAction. */
export function browserActionBody(approval: Pick<Approval, 'browserAction'>, imageRef?: BrowserActionImageRef): HTMLElement {
  const action = approval.browserAction;
  const box = node('div', 'browser-action');
  if (!action) return box;
  box.append(browserOriginLines({ origin: action.origin, url: action.url }));
  // Use only the main process insecure flag for the unencrypted connection indicator.
  if (action.insecure) box.append(node('div', 'browser-vault-insecure', t('browser.vault.insecure')));
  const risks = node('div', 'browser-action-risks');
  risks.setAttribute('aria-label', t('browser.approval.action.risks'));
  for (const risk of action.risks) risks.append(node('span', 'browser-action-risk', t(`browser.approval.action.risk.${risk}`)));
  box.append(risks);
  const fields = node('dl', 'lair-approval-fields browser-action-fields');
  const add = (label: string, value: string, mono = false) => {
    const text = node('dd', mono ? 'browser-action-quote' : '', value);
    text.title = value;
    fields.append(node('dt', '', label), text);
  };
  add(t('browser.approval.action.op'), t(`browser.approval.action.op.${action.op}`));
  // Saved logins show the masked ID as target and site in the origin line above. Omit the internal login role.
  // For codes and profiles replace the target with field type labels, counts and section types only. Omit raw page text.
  // Distinguish entries sharing an origin by masked ID for codes or Profile N from browser_profiles for profiles.
  if (action.fill) {
    add(t('browser.approval.action.fill'), fillSummary(action.fill));
    if (action.fill.part === 'profile' && action.fill.index !== undefined) add(t('browser.approval.action.profileUse'), t('browser.approval.action.profileNumber', { n: action.fill.index }));
    else if (action.fill.part === 'code' && action.target?.name) add(t('browser.approval.action.login'), action.target.name);
  } else if (action.target && action.op === 'fill-login') add(t('browser.approval.action.login'), action.target.name || t('browser.approval.action.noName'));
  else if (action.target) add(t('browser.approval.action.target'), [action.target.role, action.target.name || t('browser.approval.action.noName')].filter(Boolean).join(' · '));
  if (action.destination) add(t('browser.approval.action.destination'), action.destination);
  if (action.text) add(t('browser.approval.action.text'), action.text, true);
  if (action.dialog) add(t('browser.approval.action.dialog'), action.dialog, true);
  // Insert page or file names only via textContent. Full paths are never supplied.
  if (action.op === 'upload' && action.files?.length) {
    const total = action.files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0);
    const list = node('ul', 'browser-action-files');
    for (const file of action.files) {
      const item = node('li', '', `${file.name} · ${fileSize(file.size)}`);
      item.title = file.name;
      list.append(item);
    }
    // Allow up to five file rows without the 4.8em limit on other fields.
    const value = node('dd', 'browser-action-filelist');
    value.append(node('span', '', t('browser.approval.action.filesSummary', { n: action.files.length, size: fileSize(total) })), list);
    fields.append(node('dt', '', t('browser.approval.action.files')), value);
  }
  box.append(fields);
  if (action.image && imageRef) box.append(actionShot(action.image, action.rect, imageRef));
  return box;
}

/** Explain detection limits and why overlapping human-only categories prevent skipping future prompts. */
export function browserActionNotes(approval: Pick<Approval, 'browserAction'>): HTMLElement[] {
  // For login fills explain secret handling and mandatory prompts instead of detection limits. No screenshot.
  if (approval.browserAction?.op === 'fill-login') {
    const notes = [node('p', 'lair-approval-note', t('browser.approval.action.credentialNote'))];
    if (!browserActionRemember(approval)) notes.push(node('p', 'lair-approval-note', t('browser.approval.action.credentialOnce')));
    return notes;
  }
  if (approval.browserAction?.op === 'fill-code' || approval.browserAction?.op === 'fill-profile') {
    const part = approval.browserAction.op === 'fill-code' ? 'code' : 'profile';
    const notes = [node('p', 'lair-approval-note', t(`browser.approval.action.fillNote.${part}`))];
    if (!browserActionRemember(approval)) notes.push(node('p', 'lair-approval-note', t('browser.approval.action.fillOnce')));
    return notes;
  }
  const notes =[node('p', 'lair-approval-note', t('browser.approval.action.explain'))];
  if (approval.browserAction && !browserActionRemember(approval)) notes.push(node('p', 'lair-approval-note', t('browser.approval.action.humanOnly')));
  return notes;
}

/**
 * Allow once, skip future prompts for this category on this site (only if remember is true), or deny.
 * remember comes from browserActionRemember(approval).
 */
export function browserActionActions(remember: boolean, disabled: boolean, respond: BrowserApprovalOptions['respond'], busyText = ''): HTMLElement {
  const actions = node('div', 'lair-approval-actions browser-approval-actions');
  const add = (text: string, className: string, run: () => void) => {
    const button = node('button', className, busyText || text);
    button.type = 'button';
    button.disabled = disabled;
    button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) run(); });
    actions.append(button);
  };
  add(actionScopeLabel('once'), 'btn btn-primary', () => respond('accept', 'once'));
  if (remember) add(actionScopeLabel('project'), 'btn btn-ghost', () => respond('accept', 'project'));
  add(t('browser.approval.decline'), 'btn btn-ghost', () => respond('decline'));
  return actions;
}

export interface BrowserActionOptions extends BrowserApprovalOptions {
  /** Chat and request for loading the action screenshot. Omit the image if absent. */
  imageRef?: BrowserActionImageRef;
}

export function browserActionCard(approval: Approval, options: BrowserActionOptions): HTMLElement {
  const card = node('section', `lair-approval lair-browser-approval lair-browser-action-card is-${approval.status}`);
  card.dataset.approvalId = approval.id;
  card.setAttribute('aria-label', t('browser.approval.action.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('warning', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', t('browser.approval.action.title')));
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  const scope = approval.status === 'accepted' && approval.scope ? actionScopeLabel(approval.scope) : '';
  head.append(options.busy ? approvalStatusEl('pending', t('browser.approval.busy'), '') : approvalStatusEl(approval.status, statusText(approval.status), [scope, elsewhere ? t('browser.approval.answeredElsewhere', { where: elsewhere }) : ''].filter(Boolean).join(' · ')));
  card.append(head, browserActionBody(approval, options.imageRef));
  const pending = approval.status === 'pending';
  if (pending) card.append(...browserActionNotes(approval));
  else if (approval.status === 'expired') card.append(node('p', 'lair-approval-note', t('browser.approval.expiredNote')));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) card.append(browserActionActions(browserActionRemember(approval), options.busy || options.disabled, options.respond));
  return card;
}

// Reuse the approval card for MCP tools. Offer persistent permission only in the local Lair app window.

/** True for the local Lair app window. Web and remote windows can allow only this call. */
export function mcpRememberAllowed(): boolean { return window.lair.remote.mode !== 'remote'; }

export interface McpToolApprovalOptions {
  busy: boolean;
  disabled: boolean;
  error?: string;
  respond(decision: 'accept' | 'decline', remember?: true): void;
}

/** Bold server and tool names, read-only indicator, change summary and collapsed input. */
export function mcpToolLines(approval: Pick<Approval, 'mcp'>): HTMLElement {
  const mcp = approval.mcp;
  const box = node('div', 'browser-approval-target');
  const title = node('strong', 'browser-approval-origin', t('browser.approval.mcp.heading', { server: mcp?.label ?? t('browser.approval.mcp.unknownServer'), tool: mcp?.title || mcp?.tool || t('browser.approval.mcp.unknownTool') }));
  title.title = mcp?.tool ?? '';
  box.append(title);
  if (mcp?.title && mcp.tool && mcp.title !== mcp.tool) box.append(node('span', 'browser-approval-url', mcp.tool));
  const kind = mcp?.readOnly ? node('span', 'browser-approval-url', t('browser.approval.mcp.readOnly'))
    : mcp ? node('span', 'lair-approval-note', mcp.destructive ? t('browser.approval.mcp.destructive') : t('browser.approval.mcp.write')) : undefined;
  if (kind) { kind.title = t('browser.approval.mcp.kindHint'); box.append(kind); }
  if (mcp?.writeConfirm) box.append(node('span', 'browser-approval-url', t('browser.approval.mcp.writeConfirm')));
  if (mcp?.changed) box.append(node('span', 'lair-approval-note', t('browser.approval.mcp.changed')));
  if (mcp?.input) {
    const details = node('details', 'lair-approval-details');
    details.append(node('summary', '', t('browser.approval.mcp.input')), node('pre', '', mcp.input));
    box.append(details);
  }
  return box;
}

/** Allow, deny or always allow (local Lair app window only). All mcp-tool approvals concern app-listed servers. */
export function mcpToolActions(approval: Pick<Approval, 'mcp'>, disabled: boolean, respond: McpToolApprovalOptions['respond'], busyText = ''): HTMLElement {
  const actions = node('div', 'lair-approval-actions browser-approval-actions');
  const add = (text: string, className: string, run: () => void) => {
    const button = node('button', className, busyText || text);
    button.type = 'button';
    button.disabled = disabled;
    button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) run(); });
    actions.append(button);
  };
  add(t('browser.approval.accept'), 'btn btn-primary', () => respond('accept'));
  if (approval.mcp && mcpRememberAllowed()) add(t('browser.approval.mcp.remember'), 'btn btn-ghost', () => respond('accept', true));
  add(t('browser.approval.decline'), 'btn btn-ghost', () => respond('decline'));
  return actions;
}

export function mcpToolCard(approval: Approval, options: McpToolApprovalOptions): HTMLElement {
  const card = node('section', `lair-approval lair-browser-approval is-${approval.status}`);
  card.dataset.approvalId = approval.id;
  card.setAttribute('aria-label', t('browser.approval.mcp.aria'));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', t('browser.approval.mcp.title')));
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  head.append(options.busy ? approvalStatusEl('pending', t('browser.approval.busy'), '')
    : approval.auto ? approvalStatusEl(approval.status, statusText(approval.status), t('browser.approval.mcp.auto'))
    : approvalStatusEl(approval.status, statusText(approval.status), elsewhere ? t('browser.approval.answeredElsewhere', { where: elsewhere }) : ''));
  card.append(head, mcpToolLines(approval));
  const pending = approval.status === 'pending';
  if (approval.status === 'expired') card.append(node('p', 'lair-approval-note', t('browser.approval.expiredNote')));
  if (options.error) { const notice = node('p', 'lair-inline-error', options.error); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (pending) card.append(mcpToolActions(approval, options.busy || options.disabled, options.respond));
  return card;
}
