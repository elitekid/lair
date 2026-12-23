/**
 * Web settings connection card groups seven connection stages seen by this browser and the browser's capabilities.
 * Subscribe to window.lair.webConnection from the web bridge for automatic redraw. Return an empty element outside web when absent.
 * Reuse remote-settings.ts card, row and badge classes. Mark unknown results as unverified and never imply success.
 */
import type { WebConnectionState } from '../shared/contracts.js';
import { fillDiagnosis, type DiagnosisResult, type DiagnosisStep } from '../remote/diagnosis.js';
import { node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t, diagnosisResultText, diagnosisStageText } from '../shared/i18n/remote.js';

type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'info';

const TONE: Record<DiagnosisResult, Tone> = { ok: 'ok', fail: 'bad', guarded: 'warn', unknown: 'muted', skip: 'muted' };

const root = node('div', 'lair-web-connection');
let unsubscribe: (() => void) | null = null;
let subscribedTo: unknown = null;

function badge(text: string, tone: Tone): HTMLElement {
  const element = node('span', `rs-badge is-${tone}`);
  // Show full text in a tooltip when truncated in narrow spaces.
  const label = node('span', 'rs-badge-text', text);
  label.title = text;
  element.append(node('span', 'rs-badge-dot'), label);
  return element;
}

/** Each v2 row has a name (cv-name), optional nonempty description (cv-desc) and right-side badge. */
function row(label: string, desc: string, ...side: HTMLElement[]): HTMLElement {
  const element = node('div', 'sp-row');
  const text = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  name.append(node('span', '', label));
  text.append(name);
  if (desc) text.append(node('span', 'cv-desc', desc));
  if (side.length) {
    const actions = node('div', 'lair-setup-side');
    actions.append(...side);
    element.append(text, actions);
  } else element.append(text);
  return element;
}

const clock = (at: string) => new Date(at).toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });

/** Browser name and major version. Match specific names first because Chromium user agents contain both Chrome and Safari. */
function browserName(ua: string): { name: string; major: string } | null {
  const pick = (re: RegExp, name: string) => { const hit = re.exec(ua); return hit ? { name, major: hit[1] } : null; };
  return pick(/Edg\/(\d+)/, 'Edge') ?? pick(/Firefox\/(\d+)/, 'Firefox') ?? pick(/Chrome\/(\d+)/, 'Chrome') ?? pick(/Version\/(\d+)[^ ]* .*Safari\//, 'Safari');
}

// Use a getter to read after language selection. Module initialization would freeze the earlier language.
const PERMISSION_TEXT: Record<string, string> = { get full() { return t('remote.web.permFull'); }, get 'view-only'() { return t('remote.web.permView'); } };

function steps(state: WebConnectionState): DiagnosisStep[] {
  const guarded = state.gate === 'login' || state.gate === 'redirect';
  const gateText = state.gate === 'login' ? t('remote.web.gateLogin')
    : state.gate === 'redirect' ? t('remote.web.gateRedirect') : '';
  const list: DiagnosisStep[] = [];
  list.push(guarded
    ? { stage: 'address', result: 'guarded', detail: t('remote.web.addrGuarded', { address: state.address }) }
    : { stage: 'address', result: 'ok', detail: t('remote.web.addrOk', { address: state.address }) });
  list.push(state.secure
    ? { stage: 'tls', result: 'ok', detail: t('remote.web.tlsOk') }
    : { stage: 'tls', result: 'fail', detail: t('remote.web.tlsFail') });
  list.push(state.gate === 'reached' ? { stage: 'gate', result: 'ok', detail: t('remote.web.gateOk') }
    : guarded ? { stage: 'gate', result: 'guarded', detail: gateText }
      : { stage: 'gate', result: 'unknown', detail: t('remote.web.gateUnknown') });
  if (state.socket === 'revoked') list.push({ stage: 'register', result: 'fail', detail: t('remote.web.registerRevoked') });
  else if (state.register) {
    const permission = PERMISSION_TEXT[state.register.permission] ?? '';
    const expires = state.register.expiresAt ? t('remote.web.rememberUntil', { date: new Date(state.register.expiresAt).toLocaleDateString(uiLocale()) }) : '';
    list.push({ stage: 'register', result: 'ok', detail: [t('remote.web.registerOk'), permission, expires].filter(Boolean).join(' · '), at: state.register.at });
  } else list.push({ stage: 'register', result: 'unknown', detail: t('remote.web.registerUnknown') });
  list.push(state.contract === true ? { stage: 'contract', result: 'ok', detail: t('remote.web.contractOk') }
    : state.contract === false ? { stage: 'contract', result: 'fail', detail: t('remote.web.contractFail') }
      : { stage: 'contract', result: 'unknown', detail: state.socket === 'connected' ? t('remote.web.contractNoHello') : t('remote.web.contractNoSocket') });
  list.push(state.runnerAt
    ? { stage: 'runner', result: 'ok', detail: t('remote.web.runnerOk', { time: clock(state.runnerAt) }), at: state.runnerAt }
    : { stage: 'runner', result: 'unknown', detail: t('remote.web.runnerUnknown') });
  if (!state.engines) list.push({ stage: 'engines', result: 'unknown', detail: t('remote.web.enginesUnknown') });
  else list.push({ stage: 'engines', result: state.engines.ready > 0 ? 'ok' : 'fail',
    detail: `${t('remote.web.enginesReady', { total: state.engines.total, ready: state.engines.ready })}${state.engines.detail ? ` ${state.engines.detail}` : ''}` });
  return list;
}

/** Each section contains an h3 heading, optional description and card. */
function section(id: string, title: string, desc: string, card: HTMLElement): HTMLElement {
  const element = node('section', 'cv-section');
  element.setAttribute('aria-labelledby', id);
  const head = node('div', 'cv-section-head');
  const heading = node('h3', '', title);
  heading.id = id;
  head.append(heading);
  element.append(head);
  if (desc) element.append(node('p', 'cv-section-desc', desc));
  element.append(card);
  return element;
}

function browserCard(state: WebConnectionState): HTMLElement {
  const card = node('div', 'sp-card cv-card');
  const ua = browserName(navigator.userAgent);
  card.append(row(t('remote.web.browser'), ua ? t('remote.web.browserVersion', { name: ua.name, major: ua.major }) : t('remote.web.browserUnknownDesc'),
    badge(ua ? `${ua.name} ${ua.major}` : t('remote.web.browserUnknown'), ua ? 'info' : 'muted')));
  const secure = window.isSecureContext;
  card.append(row(t('remote.web.secure'), secure ? t('remote.web.secureOk') : t('remote.web.secureFail'), badge(secure ? t('remote.web.yes') : t('remote.web.no'), secure ? 'ok' : 'bad')));
  const video = {
    seen: { tone: 'ok' as Tone, text: t('remote.web.videoSeen'), desc: t('remote.web.videoSeenDesc') },
    candidate: { tone: 'ok' as Tone, text: t('remote.web.videoCandidate'), desc: t('remote.web.videoCandidateDesc') },
    'no-candidate': { tone: 'warn' as Tone, text: t('remote.web.videoNoCandidate'), desc: t('remote.web.videoNoCandidateDesc') },
    none: { tone: 'bad' as Tone, text: t('remote.web.no'), desc: t('remote.web.videoNoneDesc') },
    unknown: { tone: 'muted' as Tone, text: t('remote.web.unknown'), desc: t('remote.web.videoUnknownDesc') },
  }[state.screenVideo];
  card.append(row(t('remote.web.video'), video.desc, badge(video.text, video.tone)));
  const clipboard = typeof navigator.clipboard?.writeText === 'function' && typeof navigator.clipboard?.readText === 'function';
  card.append(row(t('remote.web.clipboard'), clipboard ? t('remote.web.clipboardOk') : t('remote.web.clipboardFail'),
    badge(clipboard ? t('remote.web.unknown') : t('remote.web.no'), clipboard ? 'muted' : 'bad')));
  return card;
}

function render(state: WebConnectionState): void {
  const seen = node('div', 'sp-card cv-card');
  for (const step of fillDiagnosis(steps(state))) {
    seen.append(row(diagnosisStageText(step.stage), step.detail, badge(diagnosisResultText(step.result), TONE[step.result])));
  }
  root.replaceChildren(
    section('cv-h-web-seen', t('remote.web.seenTitle'), t('remote.web.seenDesc'), seen),
    section('cv-h-web-browser', t('remote.web.browserTitle'), '', browserCard(state)));
}

/** Return the same element each time, empty outside web. Resubscribe when the bridge changes or is recreated. */
export function webConnectionCard(): HTMLElement {
  const source = window.lair?.webConnection;
  if (!source) { root.replaceChildren(); return root; }
  if (subscribedTo !== source) {
    unsubscribe?.();
    subscribedTo = source;
    unsubscribe = source.subscribe(render);
  }
  render(source.get());
  return root;
}
