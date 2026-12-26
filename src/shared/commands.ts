// Static command metadata includes IDs, categories, default shortcuts (bind), menu positions and web availability.
// renderer/command-handlers.ts and MAIN_ACTIONS in desktop/main.ts handle execution.
// i18n/commands.ts supplies names and aliases. Both handler tables derive key types here so type checking catches added or removed IDs.
import type { ScreenCommandAi } from './app-action-wire';
import { CAPTURE_DEFAULT_KEYS } from './keybindings';

export type CommandGroup = 'go' | 'chat' | 'pane' | 'view' | 'project' | 'settings' | 'help';
/** Group order in the palette, shortcut settings and cheat sheet. */
export const COMMAND_GROUP_ORDER: readonly CommandGroup[] = ['go', 'chat', 'pane', 'view', 'project', 'settings', 'help'];

export interface CommandInfo {
  /** Kebab-case ID with dictionary key commands.<id>. */
  id: string;
  group: CommandGroup;
  /**
   * Specify keys as Electron accelerators from src/shared/keybindings.ts. The UI derives display labels.
   * The desktop app menu handles primary shortcuts in the active MENU_LAYOUT. renderer/keybindings.ts handles the rest.
   * default lists shortcuts with the primary menu shortcut first. web overrides workspace defaults, optionally by { mac, other }. Omit to filter unsupported or browser-reserved defaults, or use null for none.
   * fixed prevents user customization.
   */
  bind?: { default: readonly string[] | { mac: readonly string[]; other: readonly string[] }; web?: readonly string[] | { mac: readonly string[]; other: readonly string[] } | null; fixed?: true };
  /** renderer handles shortcuts displayed without menu registration. Otherwise the app menu handles primary menu shortcuts. */
  keyOwner?: 'renderer';
  /** main handles both menu and palette activation. */
  runs: 'screen' | 'main';
  /** window targets the computer hosting this window and data targets the connected data source. */
  target: 'window' | 'data';
  /** Web palette visibility requires web === true and a visible handler. */
  web: boolean;
  /** Desktop dictionary key preserving menu wording when it differs from the palette name. */
  menuLabel?: string;
  /** Disable in the app menu and omit from palette and shortcut lists in single-window guest mode connected to another computer. */
  guestHidden?: true;
  /**
   * AI command access. view navigates without changing data, execution, processes, window lifetime or recordings
   * or opening input or selection dialogs. It includes search bars, splitting and closing panes for a specified chat, and zoom
   * via runMenuCommand even though zoom runs in main. setting saves only preferences. Default all other or unknown commands to closed.
   * AI-only commands live in screen-ai-commands.ts.
   */
  ai: ScreenCommandAi;
}

const win = 'window' as const;
const data = 'data' as const;
const screen = 'screen' as const;
const main = 'main' as const;
const view = 'view' as const;
const setting = 'setting' as const;
const closed = 'closed' as const;

export const COMMAND_TABLE = [
  // Navigation
  { id: 'command-palette', group: 'go', bind: { default: ['CmdOrCtrl+K'] }, runs: screen, target: win, web: true, ai: closed },
  { id: 'go-home', group: 'go', bind: { default: ['CmdOrCtrl+Shift+H'] }, runs: screen, target: win, web: true, ai: closed },
  { id: 'toggle-sidebar', group: 'go', bind: { default: ['CmdOrCtrl+B'], web: null }, runs: screen, target: win, web: true, ai: view },
  { id: 'focus-composer', group: 'go', bind: { default: ['CmdOrCtrl+L'], web: null }, runs: screen, target: win, web: true, ai: closed },
  // workspace-1…9 are configurable but unbound by default because pane-set-1…9 use Cmd/Ctrl+number.
  { id: 'workspace-1', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.chatWorkspace', ai: view },
  { id: 'workspace-2', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-3', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-4', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-5', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-6', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-7', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-8', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.projectNth', ai: view },
  { id: 'workspace-9', group: 'go', bind: { default: [] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.lastWorkspace', ai: view },
  { id: 'workspace-next', group: 'go', bind: { default: { mac: ['CmdOrCtrl+Ctrl+]'], other: ['Ctrl+Shift+.'] } }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.nextWorkspace', ai: view },
  { id: 'workspace-previous', group: 'go', bind: { default: { mac: ['CmdOrCtrl+Ctrl+['], other: ['Ctrl+Shift+,'] } }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.previousWorkspace', ai: view },
  // The renderer handles region cycling directly outside the menu.
  { id: 'focus-next-region', group: 'go', bind: { default: ['F6'], fixed: true }, runs: screen, target: win, web: true, ai: view },
  { id: 'focus-previous-region', group: 'go', bind: { default: ['Shift+F6'], fixed: true }, runs: screen, target: win, web: true, ai: view },
  { id: 'next-attention', group: 'go', bind: { default: ['CmdOrCtrl+Shift+U'] }, runs: screen, target: win, web: true, ai: view },
  // Only the project attention filter toggle has a default shortcut. CmdOrCtrl+Alt+Shift+A avoids other commands, OS shortcuts and browser keys
  // including web board CmdOrCtrl+Alt+A and capture board CmdOrCtrl+Alt+Shift+B/T. The selection menu is palette-only, unbound and closed to AI.
  { id: 'project-view-attention', group: 'go', bind: { default: ['CmdOrCtrl+Alt+Shift+A'] }, runs: screen, target: win, web: true, ai: view },
  { id: 'project-view-menu', group: 'go', runs: screen, target: win, web: true, ai: closed },
  { id: 'quick-open', group: 'go', bind: { default: ['CmdOrCtrl+P'] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.quickOpen', ai: closed },
  { id: 'search-files', group: 'go', bind: { default: ['CmdOrCtrl+Shift+F'] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.searchFiles', ai: view },
  { id: 'next-tab', group: 'go', bind: { default: ['CmdOrCtrl+Shift+]', 'Ctrl+Tab'], web: ['CmdOrCtrl+Shift+]'] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.nextTab', ai: view },
  { id: 'previous-tab', group: 'go', bind: { default: ['CmdOrCtrl+Shift+[', 'Ctrl+Shift+Tab'], web: ['CmdOrCtrl+Shift+['] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.previousTab', ai: view },
  // The menu displays chat back/forward shortcuts but the renderer handles them (keyOwner). Browsers reserve these keys on web.
  { id: 'session-back', group: 'go', bind: { default: { mac: ['CmdOrCtrl+['], other: ['Alt+Left'] }, web: null }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'session-forward', group: 'go', bind: { default: { mac: ['CmdOrCtrl+]'], other: ['Alt+Right'] }, web: null }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'close-tab', group: 'go', bind: { default: ['CmdOrCtrl+W'], web: null }, runs: screen, target: win, web: false, menuLabel: 'desktop.menu.closeTab', ai: closed },
  { id: 'close-window', group: 'go', bind: { default: ['CmdOrCtrl+Shift+W'], web: null }, runs: main, target: win, web: false, menuLabel: 'desktop.menu.closeWindow', ai: closed },
  // New local window is configurable but unbound. CmdOrCtrl+N and Shift+N create regular and temporary chats. Ctrl+Alt conflicts with Windows AltGr.
  // Window lifetime changes are closed here. The AI uses new-window in screen-ai-commands.ts with a change card.
  { id: 'new-window', group: 'go', runs: main, target: win, web: false, guestHidden: true, ai: closed },
  // Computer switching is desktop-only. Web has no shortcut or palette entry.
  // CmdOrCtrl+Shift+L is free because go-home uses Shift+H and open-add-menu uses Shift+K.
  // AI view access opens the computer list in the requesting window without selecting a computer. Actual connection changes use
  // switch-computer, open-computer-window and disconnect-computer in screen-ai-commands.ts with change cards. Views without the list pill return hidden.
  { id: 'open-computer-list', group: 'go', bind: { default: ['CmdOrCtrl+Shift+L'], web: null }, runs: screen, target: win, web: false, menuLabel: 'desktop.menu.switchComputer', ai: view },
  // Return a connected window to this computer via the remote menu, command list, first pill list entry or custom shortcut. No default key. Closed here because AI uses switch-computer with computer: local and a change card.
  { id: 'switch-to-local', group: 'go', runs: screen, target: win, web: false, menuLabel: 'desktop.menu.backToLocal', ai: closed },
  // Chats
  { id: 'new-chat', group: 'chat', bind: { default: ['CmdOrCtrl+N'], web: ['CmdOrCtrl+Alt+N'] }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.newChat', ai: view },
  { id: 'role-policy-session', group: 'chat', runs: screen, target: win, web: true, ai: view },
  { id: 'delegate-direct', group: 'chat', runs: screen, target: win, web: true, ai: closed },
  { id: 'temporary-chat', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+N'], web: null }, runs: screen, target: win, web: true, ai: view },
  { id: 'stop-reply', group: 'chat', bind: { default: ['CmdOrCtrl+.'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'rename-chat', group: 'chat', bind: { default: ['F2'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'copy-chat-name', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  { id: 'copy-chat-ref', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+C'], web: null }, runs: screen, target: data, web: true, ai: closed },
  { id: 'favorite-chat', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  { id: 'move-chat-folder', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  { id: 'export-chat', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  { id: 'restart-here', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  // AI changes to approval mode follow the calling chat's approval mode and consent for prompts.
  { id: 'chat-approval-ask', group: 'chat', runs: screen, target: data, web: true, ai: setting },
  { id: 'chat-approval-workspace', group: 'chat', runs: screen, target: data, web: true, ai: setting },
  { id: 'chat-approval-full', group: 'chat', runs: screen, target: data, web: true, ai: setting },
  { id: 'open-model-picker', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+M'], web: null }, runs: screen, target: data, web: true, ai: closed },
  { id: 'open-add-menu', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+K'], web: null }, runs: screen, target: data, web: true, ai: closed },
  { id: 'copy-last-reply', group: 'chat', runs: screen, target: data, web: true, ai: closed },
  // Summarize selected text within one AI reply or the focused pane's latest reply. The renderer dispatches and backend reply-summary-run invokes the model.
  // Alt+Shift+S avoids other bindings and WEB_BROWSER_KEYS.
  { id: 'reply.summarize', group: 'chat', bind: { default: ['Alt+Shift+S'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'find-in-chat', group: 'chat', bind: { default: ['CmdOrCtrl+F'] }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.find', ai: closed },
  { id: 'find-next', group: 'chat', bind: { default: ['CmdOrCtrl+G'] }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.findNext', ai: closed },
  { id: 'find-previous', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+G'] }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.findPrevious', ai: closed },
  { id: 'voice-chat', group: 'chat', runs: screen, target: win, web: true, ai: closed },
  { id: 'dictation', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+Space'] }, runs: screen, target: win, web: true, ai: closed },
  { id: 'chat-instructions', group: 'chat', bind: { default: ['CmdOrCtrl+Shift+Y'] }, runs: screen, target: data, web: true, ai: view },
  { id: 'common-memory', group: 'chat', runs: screen, target: data, web: true, ai: view },
  // Split panes
  // Vertical splitting is closed here because AI uses screen.pane-split with direction down.
  { id: 'split', group: 'pane', bind: { default: ['CmdOrCtrl+D'], web: null }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.split', ai: closed },
  { id: 'split-down', group: 'pane', bind: { default: ['CmdOrCtrl+Shift+D'], web: null }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.splitDown', ai: closed },
  // AI closes panes through screen.pane-close.
  { id: 'close-pane', group: 'pane', runs: screen, target: win, web: true, menuLabel: 'desktop.menu.closePane', ai: closed },
  // AI closes other panes individually through screen.pane-close.
  { id: 'collapse-panes', group: 'pane', bind: { default: ['CmdOrCtrl+Alt+Shift+W'], web: null }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.collapsePanes', ai: closed },
  // Equalize pane proportions without changing panes or terminals. No shortcut.
  { id: 'equalize-panes', group: 'pane', runs: screen, target: win, web: true, ai: view },
  // The renderer handles pane shortcuts (keyOwner). Only pane-zoom displays its shortcut in the menu.
  // Move with Cmd+Option+arrows on macOS or Alt+Shift+arrows elsewhere. Chrome reserves the macOS web keys (WEB_BROWSER_KEYS), so use the pane leader there.
  { id: 'pane-focus-left', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Left'], other: ['Alt+Shift+Left'] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-focus-right', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Right'], other: ['Alt+Shift+Right'] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-focus-up', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Up'], other: ['Alt+Shift+Up'] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-focus-down', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Down'], other: ['Alt+Shift+Down'] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  // Swap via the pane leader on Windows and Linux. Ctrl+Alt+Shift+arrows conflict with GNOME workspace shortcuts, so leave them unbound.
  { id: 'pane-swap-left', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Shift+Left'], other: [] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-swap-right', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Shift+Right'], other: [] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-swap-up', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Shift+Up'], other: [] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  { id: 'pane-swap-down', group: 'pane', bind: { default: { mac: ['CmdOrCtrl+Alt+Shift+Down'], other: [] } }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  // Toggle zoom via toggleSoloPane as on title double-click. The menu only displays the shortcut.
  { id: 'pane-zoom', group: 'pane', bind: { default: ['CmdOrCtrl+Shift+Enter'] }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  // Previous pane has no default shortcut. Use the pane leader followed by semicolon.
  { id: 'pane-last', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: view },
  // The renderer handles five pane set actions via leader keys. W toggles overview (no default shortcut), ] and [ select next and previous, Tab returns to last and T creates a set.
  // pane-set-1…8 select numbered sets and pane-set-9 selects the last (ninth for nine sets). Desktop uses Cmd+1–9 on macOS and Ctrl+1–9 on Windows/Linux. MENU_LAYOUT handles configured keys under View > Pane Sets even with page focus (no keyOwner).
  // Web uses Ctrl+1–9 only on macOS where browsers use Cmd+number. Windows/Linux browsers reserve Ctrl+number and Linux Chrome/Firefox use Alt+number. Use leader W then a number.
  // User selection and input stay closed. AI lists, switches and creates sets via pane-set-* in screen-ai-commands.ts.
  { id: 'pane-sets', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-next', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-prev', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-last', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-new', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  // Move the current set one position left or right via leader Shift+[ or Shift+]. No standalone default shortcut.
  { id: 'pane-set-move-left', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-move-right', group: 'pane', keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-1', group: 'pane', bind: { default: ['CmdOrCtrl+1'], web: { mac: ['Ctrl+1'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-2', group: 'pane', bind: { default: ['CmdOrCtrl+2'], web: { mac: ['Ctrl+2'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-3', group: 'pane', bind: { default: ['CmdOrCtrl+3'], web: { mac: ['Ctrl+3'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-4', group: 'pane', bind: { default: ['CmdOrCtrl+4'], web: { mac: ['Ctrl+4'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-5', group: 'pane', bind: { default: ['CmdOrCtrl+5'], web: { mac: ['Ctrl+5'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-6', group: 'pane', bind: { default: ['CmdOrCtrl+6'], web: { mac: ['Ctrl+6'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-7', group: 'pane', bind: { default: ['CmdOrCtrl+7'], web: { mac: ['Ctrl+7'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-8', group: 'pane', bind: { default: ['CmdOrCtrl+8'], web: { mac: ['Ctrl+8'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  { id: 'pane-set-9', group: 'pane', bind: { default: ['CmdOrCtrl+9'], web: { mac: ['Ctrl+9'], other: [] } }, runs: screen, target: win, web: true, ai: closed },
  // The pane leader waits for one more user keystroke and stays closed to AI.
  { id: 'pane-leader', group: 'pane', bind: { default: ['CmdOrCtrl+;'] }, keyOwner: 'renderer', runs: screen, target: win, web: true, ai: closed },
  // Web leaves these unbound because Cmd+Option+B on macOS and Ctrl+Shift+O elsewhere open browser bookmark managers.
  { id: 'file-library', group: 'view', bind: { default: { mac: ['CmdOrCtrl+Alt+B'], other: ['Ctrl+Shift+O'] }, web: null }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.fileLibrary', ai: view },
  // The renderer handles three library tabs and name filtering outside menus. Web uses the same bindings without WEB_BROWSER_KEYS conflicts.
  // Closed to AI here. library-tab in screen-ai-commands.ts selects tabs and only users focus the name filter input.
  { id: 'file-library-workspace', group: 'view', bind: { default: { mac: ['CmdOrCtrl+Alt+1'], other: ['Shift+Alt+1'] } }, runs: screen, target: data, web: true, ai: closed },
  { id: 'file-library-session', group: 'view', bind: { default: { mac: ['CmdOrCtrl+Alt+2'], other: ['Shift+Alt+2'] } }, runs: screen, target: data, web: true, ai: closed },
  { id: 'file-library-all', group: 'view', bind: { default: { mac: ['CmdOrCtrl+Alt+3'], other: ['Shift+Alt+3'] } }, runs: screen, target: data, web: true, ai: closed },
  { id: 'file-library-filter', group: 'view', bind: { default: { mac: ['CmdOrCtrl+Alt+F'], other: ['Ctrl+Alt+F'] } }, runs: screen, target: data, web: true, ai: closed },
  // Open library favorites without a shortcut. AI uses library-tab.
  { id: 'file-library-favorites', group: 'view', runs: screen, target: data, web: true, ai: closed },
  { id: 'attention', group: 'view', bind: { default: ['CmdOrCtrl+I'] }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.attention', ai: view },
  { id: 'schedule', group: 'view', runs: screen, target: data, web: true, ai: view },
  { id: 'notepad', group: 'view', bind: { default: ['CmdOrCtrl+Shift+J'], web: null }, runs: screen, target: data, web: true, ai: view },
  // Keep an open capture board visible so an AI open request cannot accidentally toggle it closed.
  // Web uses Alt because Ctrl+Shift+A opens Chrome tab search.
  { id: 'board', group: 'view', bind: { default: ['CmdOrCtrl+Shift+A'], web: ['CmdOrCtrl+Alt+A'] }, runs: screen, target: data, web: true, ai: view },
  // Choose desktop and web capture board defaults together, avoiding macOS Cmd+Shift+3/4/5 and WEB_BROWSER_KEYS.
  // Region capture and recording match global shortcuts. The OS handles registered keys first and Lair handles disabled or unregistered ones in-app. macOS uses Cmd+Shift+9/8 to avoid system capture keys 3/4/5. AI uses the boards route for capture.
  { id: 'board-capture-area', group: 'view', bind: { default: [CAPTURE_DEFAULT_KEYS.capture], web: null }, runs: screen, target: data, web: false, ai: closed },
  { id: 'board-capture-window', group: 'view', bind: { default: ['CmdOrCtrl+Shift+9'], web: null }, runs: screen, target: data, web: false, ai: closed },
  { id: 'board-capture-display', group: 'view', bind: { default: ['CmdOrCtrl+Shift+8'], web: null }, runs: screen, target: data, web: false, ai: closed },
  // Web-only Lair screen capture and recording have no desktop bindings or palette entries. Capture a region by keyboard with the panel closed.
  { id: 'board-capture-lair-area', group: 'view', bind: { default: [], web: ['CmdOrCtrl+Shift+2'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'board-capture-lair-screen', group: 'view', bind: { default: [], web: ['CmdOrCtrl+Shift+8'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'board-record-web', group: 'view', bind: { default: [], web: ['CmdOrCtrl+Shift+6'] }, runs: screen, target: data, web: true, ai: closed },
  // Lair browser viewport and selected region capture share desktop and web shortcuts.
  { id: 'board-capture-browser', group: 'view', bind: { default: ['CmdOrCtrl+Alt+Shift+8'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'board-capture-browser-area', group: 'view', bind: { default: ['CmdOrCtrl+Alt+Shift+2'] }, runs: screen, target: data, web: true, ai: closed },
  // Local desktop recording only. Web uses board-record-web.
  { id: 'board-record-area', group: 'view', bind: { default: [CAPTURE_DEFAULT_KEYS.record], web: null }, runs: screen, target: data, web: false, ai: closed },
  { id: 'board-record-window', group: 'view', bind: { default: ['CmdOrCtrl+Shift+7'], web: null }, runs: screen, target: data, web: false, ai: closed },
  { id: 'board-record-display', group: 'view', bind: { default: ['CmdOrCtrl+Shift+1'], web: null }, runs: screen, target: data, web: false, ai: closed },
  { id: 'board-new', group: 'view', bind: { default: ['CmdOrCtrl+Alt+Shift+B'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'board-add-text', group: 'view', bind: { default: ['CmdOrCtrl+Alt+Shift+T'] }, runs: screen, target: data, web: true, ai: closed },
  { id: 'theme-light', group: 'view', runs: screen, target: win, web: true, ai: setting },
  { id: 'theme-dark', group: 'view', runs: screen, target: win, web: true, ai: setting },
  { id: 'theme-system', group: 'view', runs: screen, target: win, web: true, ai: setting },
  { id: 'theme-custom-off', group: 'view', runs: screen, target: win, web: true, ai: closed },
  { id: 'theme-custom-next', group: 'view', runs: screen, target: win, web: true, ai: closed },
  { id: 'theme-custom-undo', group: 'view', runs: screen, target: win, web: true, ai: closed },
  { id: 'style-main', group: 'view', runs: screen, target: win, web: true, ai: setting },
  { id: 'style-line', group: 'view', runs: screen, target: win, web: true, ai: setting },
  { id: 'files-folder-view', group: 'view', runs: screen, target: win, web: true, ai: view },
  { id: 'files-package-view', group: 'view', runs: screen, target: win, web: true, ai: view },
  { id: 'status-bar', group: 'view', runs: screen, target: win, web: true, ai: setting },
  // Toggle the status bar resource popover. Alt+Shift+R avoids other bindings, WEB_BROWSER_KEYS and OS shortcuts.
  // User-only popover outside the menu. AI reads the same data via {kind:'system-resources'}.
  { id: 'open-resources', group: 'view', bind: { default: ['Alt+Shift+R'] }, runs: screen, target: win, web: true, ai: closed },
  // Markdown preview change markers stay outside the menu.
  { id: 'md-change-next', group: 'view', bind: { default: ['Alt+F5'] }, runs: screen, target: win, web: true, ai: view },
  { id: 'md-change-previous', group: 'view', bind: { default: ['Alt+Shift+F5'] }, runs: screen, target: win, web: true, ai: view },
  { id: 'md-change-marks', group: 'view', runs: screen, target: win, web: true, ai: view },
  // Desktop app zoom
  // Zoom runs in main but qualifies as view. The renderer calls runMenuCommand and the main process screen command gate accepts all three.
  // Like Chrome, accept Cmd/Ctrl+= and Cmd/Ctrl++ (Shift+= on US layouts). The menu registers the first and the renderer handles the second.
  { id: 'zoom-in', group: 'view', bind: { default: ['CmdOrCtrl+=', 'CmdOrCtrl+Shift+='], web: null }, runs: main, target: win, web: false, ai: view },
  { id: 'zoom-out', group: 'view', bind: { default: ['CmdOrCtrl+-'], web: null }, runs: main, target: win, web: false, ai: view },
  { id: 'zoom-reset', group: 'view', bind: { default: ['CmdOrCtrl+0'], web: null }, runs: main, target: win, web: false, ai: view },
  // Projects
  { id: 'project-changes', group: 'project', bind: { default: { mac: ['Ctrl+Shift+G'], other: ['Ctrl+Shift+Y'] } }, runs: screen, target: data, web: true, ai: view },
  { id: 'project-files', group: 'project', bind: { default: ['CmdOrCtrl+Shift+E'] }, runs: screen, target: data, web: true, ai: view },
  { id: 'project-search', group: 'project', runs: screen, target: data, web: true, ai: view },
  { id: 'project-scripts', group: 'project', runs: screen, target: data, web: true, ai: view },
  { id: 'project-browser', group: 'project', bind: { default: ['CmdOrCtrl+Shift+B'], web: null }, runs: screen, target: data, web: true, ai: view },
  { id: 'project-sources', group: 'project', runs: screen, target: data, web: true, ai: view },
  { id: 'issue-start', group: 'project', runs: screen, target: data, web: true, ai: closed },
  { id: 'terminal', group: 'project', bind: { default: ['Ctrl+`'] }, runs: screen, target: data, web: true, menuLabel: 'desktop.menu.terminal', ai: closed },
  { id: 'terminal-claude', group: 'project', runs: screen, target: data, web: true, ai: closed },
  { id: 'terminal-codex', group: 'project', runs: screen, target: data, web: true, ai: closed },
  { id: 'terminal-grok', group: 'project', runs: screen, target: data, web: true, ai: closed },
  // Settings
  { id: 'settings', group: 'settings', bind: { default: ['CmdOrCtrl+,'], web: null }, runs: screen, target: win, web: true, menuLabel: 'desktop.menu.settings', ai: view },
  // CmdOrCtrl+/ opens keyboard-cheatsheet. Open unbound shortcut settings from the palette or menu.
  { id: 'keyboard-shortcuts', group: 'settings', runs: screen, target: win, web: true, ai: view },
  // The cheat sheet lists active shortcuts and links to shortcut settings.
  { id: 'keyboard-cheatsheet', group: 'settings', bind: { default: ['CmdOrCtrl+/'] }, runs: screen, target: win, web: true, ai: view },
  { id: 'settings-assistant', group: 'settings', runs: screen, target: data, web: true, ai: closed },
  { id: 'settings-general', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'check-local-providers', group: 'settings', runs: screen, target: data, web: true, ai: closed },
  { id: 'settings-engines', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-mcp', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-skills', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-conversation', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-delegation', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-workspace', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-terminal', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-speech', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-remote', group: 'settings', runs: screen, target: win, web: true, ai: view },
  { id: 'settings-notify', group: 'settings', runs: screen, target: win, web: true, ai: view },
  // AI can change tool confirmation settings.
  // AI can toggle OS notifications. OS permission prompts still appear.
  { id: 'notify-os-on', group: 'settings', runs: screen, target: win, web: true, ai: setting },
  { id: 'notify-os-off', group: 'settings', runs: screen, target: win, web: true, ai: setting },
  { id: 'settings-data', group: 'settings', runs: screen, target: win, web: true, ai: view },
  // Opens the two-computer comparison dialog, which exists only in local desktop windows.
  { id: 'settings-compare', group: 'settings', runs: screen, target: win, web: false, guestHidden: true, ai: closed },
  { id: 'ui-language', group: 'settings', runs: screen, target: win, web: true, ai: view },
  // Open new computer connection settings from the computer pill list. The app menu uses the computer switcher.
  { id: 'remote-connect', group: 'settings', runs: screen, target: win, web: false, ai: closed },
  { id: 'remote-popover', group: 'settings', runs: screen, target: win, web: false, ai: closed },
  // Help
  { id: 'open-work-window', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.openWorkWindow', ai: closed },
  { id: 'backup', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.backup', ai: closed },
  { id: 'restore', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.restore', ai: closed },
  { id: 'import-lair', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.importLair', ai: closed },
  { id: 'diagnostics', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.diagnostics', ai: closed },
  { id: 'remote-backup', group: 'help', runs: screen, target: data, web: true, menuLabel: 'desktop.menu.remoteBackup', ai: closed },
  { id: 'remote-restore', group: 'help', runs: screen, target: data, web: true, menuLabel: 'desktop.menu.remoteRestore', ai: closed },
  { id: 'remote-import', group: 'help', runs: screen, target: data, web: true, menuLabel: 'desktop.menu.remoteImport', ai: closed },
  { id: 'remote-restart', group: 'help', runs: screen, target: data, web: true, menuLabel: 'desktop.menu.remoteRestart', ai: closed },
  // Open diagnostics and download logs for a connected computer outside the menu.
  { id: 'remote-diagnostics', group: 'help', runs: screen, target: data, web: true, ai: view },
  { id: 'remote-logs', group: 'help', runs: screen, target: data, web: true, ai: closed },
  // Reopen the first-run setup board even after completion. No shortcut.
  { id: 'open-start-guide', group: 'help', runs: screen, target: data, web: true, ai: view },
  { id: 'log-folder', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.openLogFolder', ai: closed },
  { id: 'quit', group: 'help', bind: { default: ['CmdOrCtrl+Q'], web: null, fixed: true }, runs: main, target: win, web: false, menuLabel: 'desktop.menu.quit', ai: closed },
  // Keep restart last to match its palette position.
  { id: 'restart', group: 'help', runs: main, target: win, web: false, menuLabel: 'desktop.menu.restart', ai: closed },
] as const satisfies readonly CommandInfo[];

export type CommandEntry = typeof COMMAND_TABLE[number];
export type CommandId = CommandEntry['id'];
export type ScreenCommandId = Extract<CommandEntry, { runs: 'screen' }>['id'];
export type MainCommandId = Extract<CommandEntry, { runs: 'main' }>['id'];

/** Static metadata by ID. */
export const COMMAND_INFO: Readonly<Record<CommandId, CommandInfo>> = Object.fromEntries(COMMAND_TABLE.map(item => [item.id, item])) as Record<CommandId, CommandInfo>;

/** All commands with runs set to screen that the main process app menu may forward to the renderer. */
export const APP_COMMANDS: readonly ScreenCommandId[] = COMMAND_TABLE.filter(item => item.runs === 'screen').map(item => item.id as ScreenCommandId);
/** Commands the renderer can delegate to main via runMenuCommand. */
export const MAIN_COMMANDS: readonly MainCommandId[] = COMMAND_TABLE.filter(item => item.runs === 'main').map(item => item.id as MainCommandId);

export type MenuRole = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'minimize';
/**
 * '-' separates items, role: reserves an OS action slot and sub identifies a submenu by desktop dictionary key.
 * desktop/app-menu.ts appends registered computers at the bottom of the Window menu during construction.
 */
export type MenuEntry = CommandId | '-' | `role:${MenuRole}` | { sub: string; items: readonly MenuEntry[] };
export interface MenuLayout { lair: readonly MenuEntry[]; file: readonly MenuEntry[]; edit: readonly MenuEntry[]; view: readonly MenuEntry[]; window: readonly MenuEntry[] }

// Both modes share File, Edit, View and Window menus. Only the Lair menu differs. Preserve setAppMenu ordering and separators.
const FILE: readonly MenuEntry[] = ['new-chat', '-', 'close-tab', 'close-window'];
const EDIT: readonly MenuEntry[] = ['role:undo', 'role:redo', '-', 'role:cut', 'role:copy', 'role:paste', 'role:selectAll', '-', 'find-in-chat', 'find-next', 'find-previous'];
const VIEW: readonly MenuEntry[] = [
  'file-library', 'attention', 'split', 'split-down', 'close-pane', 'collapse-panes', 'pane-zoom', 'terminal', 'project-changes', 'quick-open', 'search-files', '-', 'next-tab', 'previous-tab', 'session-back', 'session-forward', '-',
  { sub: 'desktop.menu.workspaces', items: ['workspace-next', 'workspace-previous', '-', 'workspace-1', 'workspace-2', 'workspace-3', 'workspace-4', 'workspace-5', 'workspace-6', 'workspace-7', 'workspace-8', 'workspace-9'] },
  { sub: 'desktop.menu.paneSets', items: ['pane-set-1', 'pane-set-2', 'pane-set-3', 'pane-set-4', 'pane-set-5', 'pane-set-6', 'pane-set-7', 'pane-set-8', 'pane-set-9'] },
  '-', 'zoom-in', 'zoom-out', 'zoom-reset',
];
const WINDOW: readonly MenuEntry[] = ['role:minimize', 'new-window', 'open-work-window'];

export const MENU_LAYOUT: Readonly<Record<'local' | 'remote', MenuLayout>> = {
  local: {
    lair: ['settings', '-', 'open-work-window', 'open-computer-list', 'backup', 'restore', 'import-lair', 'diagnostics', 'log-folder', 'restart', '-', 'quit'],
    file: FILE, edit: EDIT, view: VIEW, window: WINDOW,
  },
  remote: {
    lair: ['settings', '-', 'remote-backup', 'remote-restore', 'remote-import', 'remote-restart', '-', 'open-work-window', 'open-computer-list', 'switch-to-local', 'log-folder', '-', 'quit'],
    file: FILE, edit: EDIT, view: VIEW, window: WINDOW,
  },
};

/** All command IDs in one mode's menu. */
export function menuCommandIds(mode: 'local' | 'remote'): Set<CommandId> {
  const found = new Set<CommandId>();
  const walk = (entries: readonly MenuEntry[]) => {
    for (const entry of entries) {
      if (typeof entry === 'object') walk(entry.items);
      else if (entry !== '-' && !entry.startsWith('role:')) found.add(entry as CommandId);
    }
  };
  const layout = MENU_LAYOUT[mode];
  for (const part of [layout.lair, layout.file, layout.edit, layout.view, layout.window]) walk(part);
  return found;
}
