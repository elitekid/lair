// Typing @ in the composer opens a popup above it listing working directory files and folders.
// Selecting inserts @relativePath. Folders insert @path/ and continue with their contents.
// Conversations appear first. Opening requires only an editable composer. Only files require a folder.
import { t as composerText } from '../shared/i18n/composer.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { icon, fileIcon } from './icon-render.js';
import { hostSupports } from './host-features.js';
import { mentionTabs, type MentionTab, type TurnFileRow } from './composer-sources.js';
import { kindFromFilter, noteSearchPending, pickSource, refreshSources, sourceEntries, sourceHead, type MentionKind, type SourceEntry, type SourceRow, type SourceSink, type SourceTerminal } from './mention-sources.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { MCP_MENTION_SCHEME } from '../shared/mcp-mention.js';
import type { McpServerSummary, SessionSummary } from '../shared/contracts.js';
import { matchScore, pathMatchScore, searchTokens } from '../logic/search-match.js';
import { app, listedSessions } from './state.js';
import type { MentionKind as HiddenKind } from '../shared/requests/view-options.js';
import { summaryIndex } from './sub-sessions.js';
import { basename, messageOf, node } from './util.js';

// source represents terminal, change or note candidates. more ends each type with an expansion row. See mention-sources.ts for candidates and hints.
interface Item { name: string; path: string; dir: boolean; chatId?: string; chatDescription?: { text: string; title: string }; tab?: MentionTab; mcp?: { id: string; login: boolean }; source?: SourceRow; more?: { kind: MentionKind; count: number } }
interface Context { at: number; filter: string; quoted: boolean }

export interface MentionHost {
  /** Current working directory for files only. Empty without a folder or in a terminal pane. */
  folder(): string;
  /** Allow @ in an open, unlocked composer outside terminal panes. Conversations need only this check. */
  canType(): boolean;
  /** Exclude the focused pane's conversation ID from candidates. New conversation panes have none. */
  currentSession(): string | undefined;
  /** Replace [from,to) with a marker like "[Reference 1] " and add the reference range there. Preserve normal typing undo and input events. */
  insertChatRef(title: string, id: string, from: number, to: number): void;
  /** The typed mention is already removed on tab selection. Attach a copy of the tab body here. The host reports failures. */
  attachTab(tab: MentionTab): void;
  /** Available MCP servers allowed in this conversation. Read only the UI snapshot. */
  mcpServers(): McpServerSummary[];
  /** Open terminal panes from existing UI state without IPC. */
  terminals(): SourceTerminal[];
  /** Files changed by the focused conversation's last request from existing history only. */
  turnFiles(): TurnFileRow[];
  /**
   * On terminal, change or note selection the host captures the target conversation ID and locks attachment preparation before reading. Unlock after run.
   * run attaches only via the supplied sink. For multiple conversations, terminal panes or blocked attachments the host warns without calling run.
   */
  attachSource(run: (sink: SourceSink) => Promise<void>): void;
  /** If attachments are full, blocked or in multi-conversation mode, retain the selected mention text. */
  attachBlocked(): boolean;
}

/** Types hidden by snapshot.viewOptions.mentionHidden. Hide nothing before saving or on older hosts lacking this value. */
function hiddenKinds(): readonly HiddenKind[] {
  return app.snapshot?.viewOptions?.mentionHidden ?? [];
}

/** Available types in Tab order, conversations first. Exclude future board and clipboard types. Never open on @ if all types are hidden. */
const LISTED_KINDS: readonly HiddenKind[] = ['chat', 'file', 'tab', 'mcp', 'terminal', 'changes', 'note'];

/** Row type matches the visibility setting name. Files and folders both use file. */
function itemKind(item: Item): HiddenKind {
  return item.source?.kind ?? item.more?.kind ?? (item.chatId ? 'chat' : item.tab ? 'tab' : item.mcp ? 'mcp' : 'file');
}

/** Tab cycles filters in this order with conversations first. all shows everything and each other filter expands only its type. */
type Pick = 'all' | HiddenKind;
const isSourceKind = (kind: Pick): kind is MentionKind => kind === 'terminal' || kind === 'changes' || kind === 'note';
/** Conversation and tab page size in expanded single-type views. */
const LONG_LIST = 40;

const RECENT_CHATS = 5;
const FOUND_CHATS = 8;
const RECENT_TABS = 4;
const FOUND_TABS = 8;
const FOUND_MCP = 8;
let chatTimeFormat: { locale: string; format: Intl.DateTimeFormat } | undefined;

// Reuse recency order from an empty @ for subsequent searches. Avoid presorting everything for searches immediately after list replacement.
const chatLists = new WeakMap<SessionSummary[], {
  rows: SessionSummary[];
  times: Map<SessionSummary, number>;
  sorted: boolean;
}>();

/** An empty @ shows five recent conversations. Otherwise show eight by title score. Exclude the focused conversation and temporary ones filtered by listedSessions. */
function chatItems(tokens: string[], current: string | undefined, limit?: number): Item[] {
  const source = app.snapshot?.sessions;
  if (!source) return [];
  let list = chatLists.get(source);
  if (!list) {
    list = { rows: listedSessions(), times: new Map(), sorted: false };
    chatLists.set(source, list);
  }
  const { rows, times } = list;
  const timeOf = (summary: SessionSummary) => {
    let time = times.get(summary);
    if (time === undefined) {
      time = Date.parse(summary.updatedAt);
      times.set(summary, time);
    }
    return time;
  };
  if (!list.sorted && !tokens.length) {
    rows.sort((a, b) => timeOf(b) - timeOf(a));
    list.sorted = true;
  }
  const count = limit ?? (tokens.length ? FOUND_CHATS : RECENT_CHATS);
  const ranked: { summary: SessionSummary; value: number; time: number }[] = [];
  for (const summary of rows) {
    if (summary.id === current) continue;
    const value = matchScore(tokens, summary.title || '');
    if (value < 0 || (ranked.length === count && value < ranked[count - 1].value)) continue;
    // Break ties by matching conversation timestamps only without cached recency order.
    const time = list.sorted ? 0 : timeOf(summary);
    let index = ranked.length;
    while (index) {
      const prev = ranked[index - 1];
      if (prev.value < value || (prev.value === value && prev.time < time)) index--;
      else break;
    }
    if (index === count) continue;
    if (ranked.length === count) ranked.pop();
    ranked.splice(index, 0, { summary, value, time });
    if (!tokens.length && ranked.length === count) break;
  }
  if (!ranked.length) return [];
  const sessions = summaryIndex(source);
  const locale = uiLocale();
  if (chatTimeFormat?.locale !== locale) {
    chatTimeFormat = { locale, format: new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }) };
  }
  const { format } = chatTimeFormat;
  return ranked.map(({ summary }) => {
    const path = summary.noFolder ? '' : summary.projectPath;
    const folder = path ? basename(path) : sidebarText('sidebar.folderPick.noFolder');
    const parent = summary.parentId ? sessions?.get(summary.parentId) : undefined;
    const parentText = parent ? composerText('composer.mention.chatParent', { title: parent.title || chatText('chat.ref.untitled') }) : '';
    const time = timeOf(summary);
    const activity = Number.isFinite(time) ? composerText('composer.mention.chatActivity', { time: format.format(time) }) : '';
    return {
      name: summary.title,
      path: summary.title || chatText('chat.ref.untitled'),
      dir: false,
      chatId: summary.id,
      chatDescription: {
        text: [folder, parentText, activity].filter(Boolean).join(' · '),
        title: [path || folder, parentText, activity].filter(Boolean).join(' · '),
      },
    };
  });
}

/**
 * Filter existing UI tabs without IPC.
 * An empty @ combines visible and recent tabs up to four. Otherwise show eight by title and host score. mentionTabs is empty outside local windows.
 */
function tabItems(tokens: string[], current: string | undefined, limit?: number): Item[] {
  if (!current) return [];
  const rows = mentionTabs(current);
  if (!rows.length) return [];
  const byRecent = (a: MentionTab, b: MentionTab) => b.lastUsed - a.lastUsed;
  let picked: MentionTab[];
  if (tokens.length) {
    // Score title and URL together so words can match across both.
    picked = rows.map(tab => ({ tab, value: matchScore(tokens, `${tab.title} ${tab.host}`) })).filter(row => row.value >= 0)
      .sort((a, b) => b.value - a.value || byRecent(a.tab, b.tab)).slice(0, limit ?? FOUND_TABS).map(row => row.tab);
  } else {
    const shown = rows.filter(tab => tab.shown);
    picked = [...shown, ...rows.filter(tab => !tab.shown).sort(byRecent)].slice(0, limit ?? RECENT_TABS);
  }
  return picked.map(tab => ({ name: tab.title, path: tab.title || tab.host || tab.url, dir: false, tab }));
}

/** An empty @ shows all few MCP servers. Otherwise show eight by name score. Include servers needing login with a hint. */
function mcpItems(tokens: string[], servers: McpServerSummary[]): Item[] {
  const ranked = servers.map(server => ({ server, value: matchScore(tokens, server.label) })).filter(row => row.value >= 0)
    .sort((a, b) => b.value - a.value);
  return (tokens.length ? ranked.slice(0, FOUND_MCP) : ranked).map(({ server }) => ({
    name: server.label, path: server.label, dir: false,
    mcp: { id: server.id, login: Boolean(server.auth && server.auth.state !== 'signed-in' && server.auth.state !== 'signing-in') },
  }));
}

/** Insert `@[name](mcp:id)`. Escape backslashes and square brackets in names with a backslash and replace line breaks with spaces as for conversation references. */
function mcpMentionText(name: string, id: string): string {
  const clean = name.replace(/\s*[\r\n]+\s*/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `@[${clean}](${MCP_MENTION_SCHEME}:${id})`;
}

const OPEN_AFTER = new Set([' ', '\n', '\t', '(', '[', '{', '"', "'"]);
const DELAY_MS = 80;
// Delay synchronous backend DB searches of note bodies longer than file searches to wait for typing to stop.
const SOURCE_DELAY_MS = 250;

/** Find an active mention before the cursor or return null. @"…" can include spaces. */
function contextAt(text: string, caret: number): Context | null {
  const start = caret ? text.lastIndexOf('\n', caret - 1) + 1 : 0;
  const head = text.slice(start, caret);
  const quotedAt = head.search(/@"(?:[^"\\\n]|\\.)*$/);
  if (quotedAt >= 0 && (quotedAt === 0 || OPEN_AFTER.has(head[quotedAt - 1]))) {
    return { at: start + quotedAt, filter: head.slice(quotedAt + 2).replace(/\\"/g, '"'), quoted: true };
  }
  const at = head.search(/@[^\s@]*$/);
  if (at < 0) return null;
  if (at > 0 && !OPEN_AFTER.has(head[at - 1])) return null;
  return { at: start + at, filter: head.slice(at + 1), quoted: false };
}

function mentionText(path: string, dir: boolean): string {
  const tail = dir ? '/' : '';
  return /[\s"]/.test(path) ? `@"${path.replace(/"/g, '\\"')}${tail}"` : `@${path}${tail}`;
}

export function wireMention(prompt: HTMLTextAreaElement, host: MentionHost): void {
  let pop: HTMLDivElement | null = null;
  let items: Item[] = [];
  let selected = 0;
  let shown = false;
  let ticket = 0;
  let timer = 0;
  let note = '';
  let dismissedAt = -1;
  let queried = '';
  // Folder, query and @ position when items loaded. Any mismatch with current input means stale results.
  let listKey = '';
  // Record the active @ position on open and reset to -1 in close(). Continue queries from here across spaces.
  let open = -1;
  // When opening with a folder and pending file lookup, fix height at the limit to prevent rows shifting on arrival.
  let pinned = false;
  // Keep leading groups (terminals, changes, notes, tabs, MCP servers and conversations) separate so load and applyFront update only their respective portions.
  let front: Item[] = [];
  // Type expanded via Show more. Collapse on query changes and ignore if the filter differs.
  let expanded: { kind: MentionKind; filter: string } | null = null;
  // Only a type name was typed. Expand that type alone without fetching files.
  let kindOnly = false;
  // Tab filter resets to all on close. Fetch files only for all or file.
  let pick: Pick = 'all';
  // Button row types computed by sync only on key changes. Arrow navigation avoids refiltering tabs and MCP lists.
  let picks: Pick[] = ['all'];
  const noFiles = () => kindOnly || (pick !== 'all' && pick !== 'file');
  // Async source cache request number and delay timer. close() and subsequent input invalidate previous requests and clear timers.
  let sourceSeq = 0;
  let sourceTimer = 0;
  // Completed file lookup key, complete immediately without files or for type-only input. Close spaced queries only if both file and note results are empty.
  let filesDone = '';
  // Include focused conversation ID and hidden types in the key to discard stale results after pane, conversation or settings changes.
  const keyOf = (folder: string, context: Context) => `${folder}\n${context.filter}\n${context.at}\n${host.currentSession() ?? ''}\n${hiddenKinds().join(',')}\n${pick}`;
  // File group folder. Hidden files use an empty folder like folderless panes to skip quick-open and list-dir.
  // Only all and notes can have pending note body searches. Other types have nothing to wait for.
  const notePending = (filter: string) => (pick === 'all' || pick === 'note') && noteSearchPending(filter, hiddenKinds(), pick === 'note');
  const fileFolder = () => (hiddenKinds().includes('file') ? '' : host.folder());
  // Types available via Tab excluding hidden or empty types. Read UI memory only.
  const availablePicks = (): Pick[] => {
    const hidden = hiddenKinds();
    const session = host.currentSession();
    return ['all', ...LISTED_KINDS.filter(kind => !hidden.includes(kind) && (kind === 'file' ? Boolean(host.folder()) : kind === 'tab' ? Boolean(session && mentionTabs(session).length) : kind === 'mcp' ? host.mcpServers().length > 0 : true))];
  };
  const pickLabel = (kind: Pick): string => kind === 'all' ? composerText('composer.mention.kindAll') : kind === 'chat' ? composerText('composer.mention.chats') : kind === 'file' ? composerText('composer.mention.files')
    : kind === 'tab' ? composerText('composer.mention.kindTab') : kind === 'mcp' ? 'MCP' : isSourceKind(kind) ? sourceHead(kind).text : kind;

  /**
   * Current mention context before the cursor. If strict contextAt fails, use the saved open position
   * when it still holds @ and the query to the cursor contains no newline or additional @ and is at most 60 characters.
   * Initial opening requires a mention without spaces.
   */
  const current = (): Context | null => {
    const caret = prompt.selectionStart;
    const strict = contextAt(prompt.value, caret);
    if (strict) return strict;
    if (open < 0 || open >= caret || prompt.value[open] !== '@') return null;
    const span = prompt.value.slice(open, caret);
    if (span.length > 60 || /[\r\n@]/.test(span.slice(1))) return null;
    return { at: open, filter: span.slice(1), quoted: false };
  };

  const place = () => {
    if (!pop || !shown) return;
    const wrapper = (prompt.closest('.input-wrapper') ?? prompt).getBoundingClientRect();
    const viewW = document.documentElement.clientWidth;
    const viewH = document.documentElement.clientHeight;
    const width = Math.min(520, wrapper.width, viewW - 16);
    pop.style.width = `${width}px`;
    pop.style.left = `${Math.max(8, Math.min(wrapper.left, viewW - 8 - width))}px`;
    pop.style.bottom = `${viewH - wrapper.top + 8}px`;
    const limit = `${Math.max(0, Math.min(320, wrapper.top - 16))}px`;
    pop.style.maxHeight = limit;
    // Keep the same height limit on resize while fixed. Overflow scrolls via overflow-y: auto on .lair-mention-pop.
    pop.style.height = pinned ? limit : '';
  };

  const close = () => {
    ticket += 1;
    clearTimeout(timer);
    sourceSeq += 1;
    clearTimeout(sourceTimer);
    shown = false;
    items = [];
    front = [];
    expanded = null;
    kindOnly = false;
    pick = 'all';
    listKey = '';
    queried = '';
    open = -1;
    pinned = false;
    if (pop) pop.style.height = '';
    pop?.classList.add('hidden');
    window.removeEventListener('resize', place);
  };
  // Hide only the popup for unmatched spaced queries. Retain the @ position and lookup key to resume after corrections without repeating identical queries.
  const hideKeepingAt = () => { const at = open, key = queried, keep = pick; close(); open = at; queried = key; pick = keep; };

  const ensure = () => {
    if (pop) return pop;
    pop = node('div', 'skills-popover lair-mention-pop hidden');
    pop.id = 'mention-popover';
    pop.setAttribute('role', 'listbox');
    pop.setAttribute('aria-label', composerText('composer.mention.aria'));
    // Keep composer focus on click.
    pop.addEventListener('mousedown', event => {
      event.preventDefault();
      const kindButton = (event.target as HTMLElement).closest<HTMLElement>('.mention-kind');
      if (kindButton) { setPick(kindButton.dataset.pick as Pick); return; }
      const row = (event.target as HTMLElement).closest<HTMLElement>('.mention-item');
      if (row) choose(Number(row.dataset.index));
    });
    document.body.appendChild(pop);
    return pop;
  };

  const paint = (reveal = false, keepScroll = false) => {
    const box = ensure();
    // Preserve scroll position when rerendering incoming files.
    const scrollTop = keepScroll ? box.scrollTop : 0;
    box.classList.remove('hidden');
    shown = true;
    const hint = node('p', 'mention-note mention-hint', composerText('composer.mention.hint'));
    const bar = node('div', 'mention-kinds');
    bar.setAttribute('role', 'group');
    bar.title = composerText('composer.mention.kindTip');
    for (const kind of picks) {
      const button = node('button', `mention-kind${kind === pick ? ' on' : ''}`, pickLabel(kind));
      button.type = 'button';
      button.tabIndex = -1;
      button.dataset.pick = kind;
      button.setAttribute('aria-pressed', String(kind === pick));
      bar.append(button);
    }
    const folder = fileFolder();
    const filter = current()?.filter ?? '';
    const firstFile = items.findIndex(item => !item.chatId && !item.tab && !item.mcp && !item.source && !item.more);
    const firstOfKind = (kind: MentionKind) => items.findIndex(item => (item.source?.kind ?? item.more?.kind) === kind);
    const firstMcp = items.findIndex(item => item.mcp);
    const firstChat = items.findIndex(item => item.chatId);
    const firstTab = items.findIndex(item => item.tab);
    const inside = filter.slice(0, Math.max(0, filter.lastIndexOf('/'))).replace(/\/+$/, '');
    const base = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folder;
    const groupHead = (text: string, iconName?: string) => {
      const header = node('div', 'skill-group-header', iconName ? undefined : text);
      // New source groups show a decorative icon hidden from assistive technology and a type name.
      if (iconName) { header.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${icon(iconName, 14)}</span>`); header.append(node('span', '', text)); }
      header.setAttribute('role', 'presentation');
      return header;
    };
    const kindHead = (kind: MentionKind) => { const head = sourceHead(kind); return groupHead(head.text, head.icon); };
    const fileHead = () => groupHead(inside ? composerText('composer.mention.inside', { path: `${inside}/` }) : folder ? composerText('composer.mention.head', { folder: base }) : composerText('composer.mention.files'));
    if (!items.length) {
      box.replaceChildren(bar, ...(folder && !noFiles() ? [fileHead()] : []), node('p', 'mention-note', note || composerText('composer.mention.empty')));
    } else {
      box.replaceChildren(bar, ...items.flatMap((item, index) => {
        const kind = item.source?.kind ?? item.more?.kind;
        const lead = pick !== 'all' && pick !== 'file' ? [] : kind ? (index === firstOfKind(kind) ? [kindHead(kind)] : []) : index === firstTab ? [groupHead(composerText('composer.mention.tabs'))] : index === firstMcp ? [groupHead(composerText('composer.mention.mcp'))] : index === firstChat ? [groupHead(composerText('composer.mention.chats'))] : index === firstFile ? [fileHead()] : [];
        const row = node('button', `mention-item${item.tab ? ' is-tab' : ''}${index === selected ? ' selected' : ''}`);
        row.type = 'button';
        row.tabIndex = -1;
        row.dataset.index = String(index);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(index === selected));
        // Use an expansion caret in the icon slot for Show more.
        const rowIcon = item.more ? icon('caret-down', 14) : item.source ? icon(sourceHead(item.source.kind).icon, 14)
          : item.tab ? icon('globe', 14) : item.mcp ? icon('wrench', 14) : item.chatId ? icon('chat-circle', 14) : item.dir ? icon('folder', 14) : fileIcon(item.name, undefined, 14);
        row.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${rowIcon}</span>`);
        if (item.more) {
          row.append(node('span', 'mention-path', composerText('composer.mention.more', { n: item.more.count })));
        } else if (item.source) {
          // New source rows use one line with title and a short right hint. Omit body previews.
          row.append(node('span', 'mention-path', item.source.title), node('span', 'mention-desc', item.source.meta));
        } else if (item.tab) {
          // Tab rows show host (or suspended status) below the title and explain that a copy goes to this conversation.
          const body = node('span', 'mention-body');
          const state = item.tab.suspended ? ` · ${composerText('composer.mention.tabPaused')}` : item.tab.shown ? ` · ${composerText('composer.mention.tabShown')}` : '';
          body.append(node('span', 'mention-path', item.tab.title || composerText('composer.mention.tabNoTitle')),
            node('span', 'mention-desc', `${item.tab.host}${state} · ${composerText('composer.mention.tabCopy')}`));
          row.title = item.tab.url;
          row.append(body);
        } else if (item.mcp) {
          // MCP rows show a one-line login hint below the name only if needed.
          const body = node('span', 'mention-body');
          body.append(node('span', 'mention-path', item.name));
          if (item.mcp.login) body.append(node('span', 'mention-desc', modelsText('models.mcp.loginRequired')));
          row.append(body);
        } else if (item.chatDescription) {
          const body = node('span', 'mention-body');
          const desc = node('span', 'mention-desc', item.chatDescription.text);
          desc.title = item.chatDescription.title;
          body.append(node('span', 'mention-path', item.path), desc);
          row.append(body);
        } else row.append(node('span', 'mention-path', item.path + (item.dir ? '/' : '')));
        return [...lead, row];
      }), ...(note ? [node('p', 'mention-note', note)] : []), ...(firstFile >= 0 ? [hint] : []));
      if (reveal) box.querySelector<HTMLElement>('.selected')?.scrollIntoView({ block: 'nearest' });
    }
    bar.querySelector<HTMLElement>('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    place();
    if (keepScroll) box.scrollTop = scrollTop;
    window.addEventListener('resize', place);
  };

  /** Recompute front groups from current input. Terminals, changes and notes use only UI memory and local caches without IPC. */
  const buildFront = (context: Context): Item[] => {
    if ((pick === 'all' || isSourceKind(pick)) && context.filter.includes('/')) return [];
    const tokens = searchTokens(context.filter);
    const session = host.currentSession();
    // Filter hidden types here before generating candidates. Avoid even reading hidden terminals and changes from host.
    const hidden = hiddenKinds();
    // Once a type such as notes is explicit, skip host reads for all other types.
    // Tab selection takes precedence even over typed type names. Compute only the selected type.
    if (pick === 'chat') return hidden.includes('chat') ? [] : chatItems(tokens, session, LONG_LIST);
    if (pick === 'tab') return hidden.includes('tab') ? [] : tabItems(tokens, session, LONG_LIST);
    if (pick === 'mcp') return hidden.includes('mcp') ? [] : mcpItems(tokens, host.mcpServers());
    if (pick === 'file') return [];
    const only = isSourceKind(pick) ? pick : kindFromFilter(context.filter, hidden);
    const sources = sourceEntries({
      filter: context.filter, tokens, folder: host.folder(), expanded: expanded && expanded.filter === context.filter ? expanded.kind : null,
      terminals: hidden.includes('terminal') || (only && only !== 'terminal') ? [] : host.terminals(),
      turnFiles: hidden.includes('changes') || (only && only !== 'changes') ? [] : host.turnFiles(), hidden,
      ...(isSourceKind(pick) ? { pick } : {}),
    });
    const itemOf = (entry: SourceEntry): Item => entry.row
      ? { name: entry.row.title, path: entry.row.title, dir: false, source: entry.row }
      : { name: '', path: '', dir: false, more: { kind: entry.kind, count: entry.more ?? 0 } };
    const hot = sources.hot.map(itemOf);
    if (sources.only) return hot;
    // Order conversations, running terminals and active changes if present, tabs, MCP servers, remaining terminals, changes and notes, then files.
    return [...(hidden.includes('chat') ? [] : chatItems(tokens, session)), ...hot, ...(hidden.includes('tab') ? [] : tabItems(tokens, session)), ...(hidden.includes('mcp') ? [] : mcpItems(tokens, host.mcpServers())),
      ...sources.rest.map(itemOf)];
  };

  const sameItem = (a: Item, b: Item): boolean => {
    if (a.source || b.source) return a.source?.kind === b.source?.kind && a.source?.id === b.source?.id;
    if (a.more || b.more) return a.more?.kind === b.more?.kind;
    if (a.chatId || b.chatId) return a.chatId === b.chatId;
    if (a.tab || b.tab) return a.tab?.id === b.tab?.id;
    if (a.mcp || b.mcp) return a.mcp?.id === b.mcp?.id;
    return a.path === b.path && a.dir === b.dir;
  };

  /**
   * Recompute and repaint only front groups. paint changes only the popup, preserving files, composer selection and focus. Follow the selected row if still present.
   * Use reveal to scroll to the first newly expanded row.
   */
  const applyFront = (context: Context, reveal = false) => {
    const previous = items[selected];
    const oldCount = front.length;
    front = buildFront(context);
    items = [...front, ...items.slice(oldCount)];
    // For empty spaced searches close only after both file and note body lookups finish. Until then wait without opening a closed popup.
    if (!items.length && !context.quoted && /\s/.test(context.filter)) {
      if (filesDone === listKey && !notePending(context.filter)) { hideKeepingAt(); return; }
      if (!shown) return;
    }
    const same = previous ? items.findIndex(item => sameItem(item, previous)) : -1;
    selected = same >= 0 ? same : Math.min(selected, Math.max(0, items.length - 1));
    if (noFiles()) note = items.length ? '' : composerText('composer.mention.emptyKind');
    else if (note === composerText('composer.mention.loading') && (filesDone === listKey || hiddenKinds().includes('file'))) note = '';
    paint(reveal, true);
  };

  /** Show more expands only that type, keeping the query and popup open. Select the first new row. */
  const expand = (kind: MentionKind, context: Context) => {
    const at = items.findIndex(item => item.more?.kind === kind);
    expanded = { kind, filter: context.filter };
    applyFront(context);
    if (at >= 0) { selected = Math.min(at, items.length - 1); paint(true, true); }
  };

  /**
   * After input asynchronously populate note lists, note body matches and Git changes. Repaint only front groups on changes.
   * Always start after a timer to avoid lookups in the opening and initial paint tick. Use 0 ms for empty @ and SOURCE_DELAY_MS while typing to avoid per-character requests.
   * Skip painting if the sequence changed or the popup closed.
   */
  const scheduleSources = (context: Context, key: string) => {
    clearTimeout(sourceTimer);
    if (context.filter.includes('/')) return;
    // Skip timers and queries when both notes and changes are hidden since no caches need filling.
    const hidden = hiddenKinds();
    if (hidden.includes('note') && hidden.includes('changes')) return;
    // Query only the explicit type. Terminals need no cache so skip Git and note lookups.
    const only = isSourceKind(pick) ? pick : kindOnly ? kindFromFilter(context.filter, hidden) : undefined;
    if (only === 'terminal' || pick === 'chat' || pick === 'file' || pick === 'tab' || pick === 'mcp') return;
    const mine = ++sourceSeq;
    const run = async () => {
      const query = kindOnly && !isSourceKind(pick) ? '' : context.filter.trim();
      const changed = await refreshSources({ folder: host.folder(), query, hidden: hiddenKinds(), only }).catch(() => false);
      if (mine !== sourceSeq || listKey !== key) return;
      // Leave visible popups unchanged if nothing changed. Still evaluate unopened spaced searches awaiting front groups even without results.
      if (!changed && shown) return;
      applyFront(context);
    };
    sourceTimer = window.setTimeout(() => { void run(); }, context.filter.trim() ? SOURCE_DELAY_MS : 0);
  };

  // Reuse the front array computed and painted once by sync on key change for both success and failure. Clear only files on lookup failure.
  const load = async (folder: string, filter: string, key: string, spaced: boolean) => {
    const mine = ++ticket;
    const slash = filter.lastIndexOf('/');
    try {
      let found: Item[];
      if (slash < 0) {
        const result = await window.lair.projectFiles({ kind: 'quick-open', folder, query: filter, ...(hostSupports('project-edit') ? { folders: true } : {}) });
        const entries = result.entries ?? (result.files ?? []).map(path => ({ name: path.slice(path.lastIndexOf('/') + 1), path, kind: 'file' as const }));
        // Keep backend score order without reranking.
        found = entries.slice(0, 50).map(entry => ({ name: entry.name, path: entry.path, dir: entry.kind === 'dir' }));
      } else {
        const result = await window.lair.projectFiles({ kind: 'list-dir', folder, path: filter.slice(0, slash).replace(/\/+$/, '') });
        const restTokens = searchTokens(filter.slice(slash + 1));
        const entries = result.entries ?? [];
        const groups = new Map<number, typeof entries>();
        for (const entry of entries) {
          const score = pathMatchScore(restTokens, entry.name);
          if (score < 0) continue;
          const group = groups.get(score);
          if (group) group.push(entry);
          else groups.set(score, [entry]);
        }
        found = [];
        for (const score of [...groups.keys()].sort((a, b) => b - a)) {
          for (const entry of groups.get(score)!) {
            found.push({ name: entry.name, path: entry.path, dir: entry.kind === 'dir' });
          }
        }
      }
      if (mine !== ticket) return;
      filesDone = key;
      // Close unmatched spaced searches instead of showing an empty hint. Wait for pending note body results so applyFront can close or paint.
      if (spaced && !front.length && !found.length) { if (!notePending(filter)) hideKeepingAt(); return; }
      items = [...front, ...found];
      listKey = key;
      // Conversations come first so selection indices remain valid. Reset to zero if out of bounds.
      if (selected >= items.length) selected = 0;
      note = '';
      paint(false, true);
    } catch (reason) {
      if (mine !== ticket) return;
      filesDone = key;
      items = front;
      if (selected >= items.length) selected = 0;
      // Remaining conversation candidates must stay selectable even if file lookup fails.
      listKey = key;
      note = composerText('composer.mention.loadFailed', { reason: messageOf(reason) });
      paint(false, true);
    }
  };

  /** Open, close or reload the popup after composer text or cursor changes. */
  const sync = () => {
    const folder = fileFolder();
    // When all types are hidden, typing @ cannot open the popup and Enter passes through without a context.
    const hidden = hiddenKinds();
    const noneShown = LISTED_KINDS.every(kind => hidden.includes(kind));
    const context = prompt.selectionStart === prompt.selectionEnd && document.activeElement === prompt && host.canType() && !noneShown ? current() : null;
    if (!context) { dismissedAt = -1; if (shown || queried) close(); return; }
    if (context.at !== dismissedAt) dismissedAt = -1;
    if (dismissedAt >= 0) { if (shown) close(); return; }
    open = context.at;
    // Reset to all if settings removed the selected type.
    const key = keyOf(folder, context);
    if (queried === key) return;
    picks = availablePicks();
    if (!picks.includes(pick)) pick = 'all';
    queried = key;
    const wasShown = shown;
    // Immediately invalidate previous requests and lists on input, folder or @ position changes.
    ticket += 1;
    clearTimeout(timer);
    // Compute conversation candidates once now and render for immediate selection without waiting for lookups.
    // Order running terminals and active changes, tabs, MCP servers, terminals, changes and notes, conversations, then files. front includes everything before files (buildFront).
    // For type-only input expand just that type without file queries. Read new source candidates only from memory here.
    kindOnly = pick === 'all' && kindFromFilter(context.filter, hidden) !== undefined;
    // File lookup starts complete for folderless panes, disabled files and type-only input.
    filesDone = folder && !noFiles() ? '' : key;
    front = buildFront(context);
    // Close unmatched spaced queries (unquoted @) instead of showing an empty hint.
    // Keep empty Tab selections open because cycling requires the button row.
    const spaced = !context.quoted && /\s/.test(context.filter) && pick === 'all';
    items = front;
    listKey = key;
    selected = 0;
    // Wait without closing for pending note body searches, which run asynchronously even without a folder or with files disabled.
    if (!folder && spaced && !front.length && !notePending(context.filter)) { hideKeepingAt(); return; }
    // Fill note lists, Git changes and note body results asynchronously after input. Open without waiting and invalidate earlier queries by sequence number.
    scheduleSources(context, key);
    // Finish with front groups immediately without file queries or delay for folderless panes or type-only input.
    // Reset scroll to top with selected reset to zero on key changes. Sync fixed height when folder availability changes while open.
    if (!folder || noFiles()) {
      // For empty spaced searches awaiting notes, keep closed popups closed until results arrive and show loading in open ones. scheduleSources then paints or closes.
      if (spaced && !front.length && !wasShown) return;
      note = noFiles() && !front.length ? composerText('composer.mention.emptyKind') : spaced && !front.length ? composerText('composer.mention.loading') : '';
      pinned = false; paint(); if (pop) pop.scrollTop = 0; return;
    }
    // Reopen hidden spaced searches only on matches to avoid flashing loading on every character. Query after DELAY_MS as when visible.
    if (spaced && !wasShown && !front.length) { timer = window.setTimeout(() => { void load(folder, context.filter, key, spaced); }, DELAY_MS); return; }
    note = composerText('composer.mention.loading');
    // Fix height and query immediately on first open. Wait DELAY_MS if already open.
    if (!wasShown || !pinned) pinned = true;
    paint();
    if (pop) pop.scrollTop = 0;
    if (wasShown) timer = window.setTimeout(() => { void load(folder, context.filter, key, spaced); }, DELAY_MS);
    else void load(folder, context.filter, key, spaced);
  };

  /** Change the type filter and recompute from scratch with selection at the top. */
  const setPick = (next: Pick) => {
    if (next === pick || !shown) return;
    pick = next;
    queried = '';
    sync();
  };
  const cyclePick = (step: number) => {
    const list = availablePicks();
    setPick(list[(Math.max(0, list.indexOf(pick)) + step + list.length) % list.length]);
  };

  const choose = (index: number) => {
    const item = items[index];
    const context = current();
    if (!item || !context || !listKey) return;
    // If input, pane or visibility changed since rendering, recompute without selecting. Never select a hidden type.
    if (listKey !== keyOf(fileFolder(), context) || hiddenKinds().includes(itemKind(item))) { sync(); return; }
    let end = prompt.selectionStart;
    if (context.quoted && prompt.value[end] === '"') end += 1;
    // Show more expands only that type, preserving text and leaving the popup open.
    if (item.more) { expand(item.more.kind, context); return; }
    // Tabs, terminals, changes and notes remove typed mentions and attach without inserting @path. Copy tabs and read other bodies after selection.
    if (item.tab || item.source) {
      const tab = item.tab;
      const source = item.source;
      const keepText = Boolean(source) && host.attachBlocked();
      close();
      prompt.focus();
      prompt.setSelectionRange(context.at, end);
      if (!keepText && !document.execCommand('delete')) {
        prompt.value = prompt.value.slice(0, context.at) + prompt.value.slice(end);
        prompt.setSelectionRange(context.at, context.at);
        prompt.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (tab) host.attachTab(tab);
      else if (source) {
        // The host captures the target conversation and lock before reading. Use folder and current reply files from selection time.
        const folder = host.folder();
        const turnFiles = host.turnFiles();
        host.attachSource(sink => pickSource(source, { folder, turnFiles, sink }));
      }
      return;
    }
    // Show conversation markers like "[Reference 1] " in the composer. The field stores original content by range (src/renderer/chat-ref-field.ts).
    if (item.chatId) {
      close();
      host.insertChatRef(item.name || chatText('chat.ref.untitled'), item.chatId, context.at, end);
      return;
    }
    // Insert `@[name](mcp:id)` literally for MCP servers. The backend gateway reads it from sent text.
    const text = item.mcp ? mcpMentionText(item.name, item.mcp.id) : mentionText(item.path, item.dir);
    const hasTail = (item.dir ? text.endsWith('/"') : false);
    const inserted = item.dir ? text : `${text} `;
    close();
    prompt.focus();
    prompt.setSelectionRange(context.at, end);
    // Preserve normal typing undo (Cmd+Z) and input events for draft saving. Fall back to direct assignment and dispatch input.
    if (!document.execCommand('insertText', false, inserted)) {
      prompt.value = prompt.value.slice(0, context.at) + inserted + prompt.value.slice(end);
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // Place the cursor before the closing quote for folders containing spaces so typing can continue.
    if (hasTail) prompt.setSelectionRange(context.at + inserted.length - 1, context.at + inserted.length - 1);
    if (item.dir) sync();
  };

  // Register before wireComposer's keydown to handle keys before composer send.
  prompt.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || !shown) return;
    const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (event.key === 'Escape') {
      stop();
      const context = current();
      dismissedAt = context ? context.at : -1;
      close();
      return;
    }
    // Recompute if visibility or pane changed since rendering. Let Enter through if no types remain and the popup closes. Otherwise block this key to prevent stale selection.
    const now = current();
    if (!now || listKey !== keyOf(fileFolder(), now)) {
      sync();
      if (shown && ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Tab' && !(event.altKey || event.metaKey || event.ctrlKey)))) stop();
      return;
    }
    // Tab cycles types even with an empty list. Only Enter selects. Shift+Tab reverses direction. Leave other modifier combinations alone.
    if (event.key === 'Tab' && !(event.altKey || event.metaKey || event.ctrlKey)) { stop(); cyclePick(event.shiftKey ? -1 : 1); return; }
    // Always intercept Enter while open even with no results to prevent sending.
    if (!items.length) {
      if (event.key === 'Enter' && !event.shiftKey) stop();
      return;
    }
    if (event.key === 'ArrowDown' && !(event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)) { stop(); selected = (selected + 1) % items.length; paint(true); }
    else if (event.key === 'ArrowUp' && !(event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)) { stop(); selected = (selected - 1 + items.length) % items.length; paint(true); }
    else if (event.key === 'Enter' && !event.shiftKey) { stop(); choose(selected); }
  });
  // Sync every input during composition so the latest character is searchable immediately. The keydown handler above prevents selection via Enter, Tab and arrows during composition.
  prompt.addEventListener('input', sync);
  prompt.addEventListener('compositionend', sync);
  // Reevaluate cursor-only movement via arrows or clicks. Up and Down are already intercepted above while open.
  prompt.addEventListener('keyup', event => { if (event.key !== 'Escape' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') sync(); });
  prompt.addEventListener('click', sync);
  prompt.addEventListener('blur', () => { dismissedAt = -1; close(); });
}
