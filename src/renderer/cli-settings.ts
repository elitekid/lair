// Command line and links in general settings. Handlers live in src/desktop/cli-install.ts.
// Two rows install or remove lair and inspect or change the lair:// handler. Omit this section in web workspaces and remote windows without bridge functions.
// Read once on settings open and refresh only after button clicks, without timers or watchers. Use only state and reason codes.
import type { CliInstallStatus, LinkHandlerStatus } from '../shared/cli-bridge.js';
import { t } from '../shared/i18n/settings.js';
import { node } from './util.js';

const SECTION_ID = 'cv-h-gen-cli';
const COMMAND_ROW = 'row-cli-command';
const LINK_ROW = 'row-cli-link';
/** Shell configuration line for when the home .local/bin directory is missing from PATH. */
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

type Notice = 'failed' | null;

function label(title: string, lines: Node[]): HTMLElement {
  const box = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  name.append(node('span', '', title));
  const desc = node('span', 'cv-desc lair-wrap');
  desc.append(...lines);
  box.append(name, desc);
  return box;
}

function row(id: string, title: string, lines: Node[], ...side: HTMLElement[]): HTMLElement {
  const element = node('div', 'sp-row');
  element.id = id;
  element.append(label(title, lines));
  if (side.length) {
    const actions = node('div', 'lair-setup-side');
    actions.append(...side);
    element.append(actions);
  }
  return element;
}

const line = (text: string): HTMLElement => node('div', '', text);

function button(id: string, text: string, disabled: boolean, click: () => void): HTMLButtonElement {
  const element = node('button', 'btn btn-sm btn-ghost', text);
  element.type = 'button';
  element.id = id;
  element.disabled = disabled;
  element.addEventListener('click', click);
  return element;
}

/** Accept onSettingsOpen from settings-view.ts to avoid importing it and creating a view cycle. */
export function wireCliSettings(onSettingsOpen: (run: () => void) => void): void {
  const bridge = window.lair;
  const page = document.querySelector<HTMLElement>('#settings-panel .sv-page[data-page="general"]');
  // Skip web workspaces without bridge functions. Connected windows have a local command endpoint, so include the section.
  if (!page || !bridge.cliInstallStatus || !bridge.cliInstall || !bridge.cliUninstall || !bridge.linkHandlerStatus || !bridge.linkHandlerSet) return;
  const api = {
    status: bridge.cliInstallStatus.bind(bridge), install: bridge.cliInstall.bind(bridge), uninstall: bridge.cliUninstall.bind(bridge),
    linkStatus: bridge.linkHandlerStatus.bind(bridge), linkSet: bridge.linkHandlerSet.bind(bridge),
  };
  const windows = window.lair.platform === 'win32';
  let section: HTMLElement | null = null;
  let command: CliInstallStatus | null = null;
  let link: LinkHandlerStatus | null = null;
  let working = false;
  let commandNotice: Notice = null;
  let linkNotice: Notice = null;

  const commandLines = (status: CliInstallStatus): Node[] => {
    const lines: Node[] = [line(t(windows ? 'settings.cli.command.descWin' : 'settings.cli.command.descUnix')), line(t(`settings.cli.command.${status.state}`))];
    if (status.path && (status.state === 'installed' || status.state === 'package' || status.state === 'other')) lines.push(line(t('settings.cli.command.path', { path: status.path })));
    // For macOS and Linux symlinks suggest a shell configuration line if the home .local/bin directory is outside PATH.
    if (status.state === 'installed' && !windows && status.onPath === false) {
      lines.push(line(t('settings.cli.command.notOnPath')), node('code', 'lair-wrap', PATH_LINE));
    }
    if (status.reason === 'new-terminal') lines.push(line(t('settings.cli.command.newTerminal')));
    if (commandNotice === 'failed' || status.reason === 'failed') lines.push(line(t('settings.cli.command.failed')));
    // Show the reason only if opening the command endpoint failed. Show nothing when open or still off.
    if (status.door?.state === 'refused') lines.push(line(t(`settings.cli.door.${status.door.reason ?? 'listen'}`)));
    return lines;
  };

  const commandSide = (status: CliInstallStatus): HTMLElement[] => {
    const text = (key: 'install' | 'uninstall') => (working ? t('settings.cli.command.busy') : t(`settings.cli.command.${key}`));
    if (status.state === 'missing') return [button('cli-command-action', text('install'), working, () => void act('install'))];
    if (status.state === 'installed') return [button('cli-command-action', text('uninstall'), working, () => void act('uninstall'))];
    return [];
  };

  const linkLines = (status: LinkHandlerStatus): Node[] => {
    const lines: Node[] = [line(t('settings.cli.link.desc'))];
    if (status.isDefault) lines.push(line(t('settings.cli.link.isDefault')));
    else lines.push(line(status.handlerName ? t('settings.cli.link.current', { name: status.handlerName }) : t('settings.cli.link.none')));
    if (!status.canSet) lines.push(line(t(status.reason === 'unsupported' ? 'settings.cli.link.unsupported' : 'settings.cli.link.dev')));
    if (linkNotice === 'failed' || status.reason === 'failed') lines.push(line(t('settings.cli.link.failed')));
    return lines;
  };

  const paint = (): void => {
    if (!section || !command || !link) return;
    const focusId = document.activeElement instanceof HTMLElement && section.contains(document.activeElement) ? document.activeElement.id : '';
    const linkSide = link.canSet && !link.isDefault ? [button('cli-link-action', working ? t('settings.cli.command.busy') : t('settings.cli.link.set'), working, () => void setLink())] : [];
    section.querySelector('.cv-card')?.replaceChildren(
      row(COMMAND_ROW, t('settings.cli.command.title'), commandLines(command), ...commandSide(command)),
      row(LINK_ROW, t('settings.cli.link.title'), linkLines(link), ...linkSide),
    );
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
  };

  const act = async (kind: 'install' | 'uninstall'): Promise<void> => {
    if (working) return;
    working = true; commandNotice = null; paint();
    try { command = await (kind === 'install' ? api.install() : api.uninstall()); } catch { commandNotice = 'failed'; }
    working = false; paint();
  };

  const setLink = async (): Promise<void> => {
    if (working) return;
    working = true; linkNotice = null; paint();
    try { link = await api.linkSet(); } catch { linkNotice = 'failed'; }
    working = false; paint();
  };

  const build = (): void => {
    if (section) return;
    section = node('section', 'cv-section');
    section.setAttribute('aria-labelledby', SECTION_ID);
    const head = node('div', 'cv-section-head');
    const title = node('h3', '', t('settings.cli.title'));
    title.id = SECTION_ID;
    head.append(title);
    section.append(head, node('div', 'sp-card cv-card'));
    (page.querySelector('#adv-general > .sv-more-body') ?? page).append(section);
  };

  // Read only when opening the section. Omit it if unreadable to avoid implying availability.
  onSettingsOpen(() => {
    if (working) return;
    void Promise.all([api.status(), api.linkStatus()]).then(([nextCommand, nextLink]) => {
      build();
      command = nextCommand; link = nextLink; commandNotice = null; linkNotice = null;
      paint();
    }, () => undefined);
  });
}
