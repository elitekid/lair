// Command search order is independent of shortcut settings and menu categories. The icon name generator also uses this table.
import type { CommandGroup, CommandId } from '../shared/commands.js';

const groups = {
  go: 'compass', chat: 'chat-circle', pane: 'squares-four', project: 'folder',
  capture: 'camera', view: 'eye', settings: 'gear-six', help: 'info',
};
export type PaletteGroup = keyof typeof groups;
export const PALETTE_GROUPS = Object.keys(groups) as PaletteGroup[];

export function paletteGroup(id: CommandId, original: CommandGroup): PaletteGroup {
  if (id === 'board' || id.startsWith('board-')) return 'capture';
  if (id.startsWith('file-library') || id.startsWith('files-') || id.startsWith('md-')
    || id.startsWith('project-view-') || id === 'quick-open' || id === 'search-files') return 'project';
  if (id === 'attention' || id === 'schedule' || id === 'notepad' || id === 'remote-popover') return 'go';
  return original;
}

const commands: Record<CommandId, string> = {
  'command-palette': 'magnifying-glass', 'go-home': 'plus', 'toggle-sidebar': 'list', 'focus-composer': 'pencil-simple',
  'workspace-1': 'folder', 'workspace-2': 'folder', 'workspace-3': 'folder', 'workspace-4': 'folder', 'workspace-5': 'folder',
  'workspace-6': 'folder', 'workspace-7': 'folder', 'workspace-8': 'folder', 'workspace-9': 'folder',
  'workspace-next': 'arrow-right', 'workspace-previous': 'arrow-left', 'focus-next-region': 'arrow-right', 'focus-previous-region': 'arrow-left',
  'next-attention': 'bell', 'project-view-attention': 'bell', 'project-view-menu': 'folder-open', 'quick-open': 'file',
  'search-files': 'magnifying-glass', 'next-tab': 'arrow-right', 'previous-tab': 'arrow-left', 'session-back': 'arrow-left',
  'session-forward': 'arrow-right', 'close-tab': 'x', 'close-window': 'x-circle', 'new-window': 'plus',
  'open-computer-list': 'monitor', 'switch-to-local': 'arrow-bend-up-left',
  'new-chat': 'plus', 'role-policy-session': 'flow-arrow', 'delegate-direct': 'flow-arrow', 'temporary-chat': 'file-dashed',
  'stop-reply': 'stop', 'rename-chat': 'pencil-simple', 'copy-chat-name': 'copy', 'copy-chat-ref': 'copy', 'favorite-chat': 'star',
  'move-chat-folder': 'folder', 'export-chat': 'export', 'restart-here': 'arrows-clockwise',
  'chat-approval-ask': 'question',
  'chat-approval-workspace': 'folder', 'chat-approval-full': 'shield-check', 'open-model-picker': 'sparkle',
  'open-add-menu': 'plus', 'copy-last-reply': 'copy', 'reply.summarize': 'list-bullets', 'find-in-chat': 'magnifying-glass',
  'find-next': 'arrow-down', 'find-previous': 'arrow-up', 'voice-chat': 'microphone', dictation: 'microphone', 'chat-instructions': 'file-text', 'common-memory': 'notebook',
  split: 'panes', 'split-down': 'panes-rows', 'close-pane': 'x', 'collapse-panes': 'arrows-in-simple', 'equalize-panes': 'equals',
  'pane-focus-left': 'arrow-left', 'pane-focus-right': 'arrow-right', 'pane-focus-up': 'arrow-up', 'pane-focus-down': 'arrow-down',
  'pane-swap-left': 'arrow-fat-left', 'pane-swap-right': 'arrow-fat-right', 'pane-swap-up': 'arrow-fat-up', 'pane-swap-down': 'arrow-fat-down',
  'pane-zoom': 'corners-out', 'pane-last': 'arrow-bend-up-left', 'pane-sets': 'stack', 'pane-set-next': 'arrow-right',
  'pane-set-prev': 'arrow-left', 'pane-set-last': 'arrow-bend-up-left', 'pane-set-new': 'plus', 'pane-set-move-left': 'arrow-fat-left',
  'pane-set-move-right': 'arrow-fat-right', 'pane-leader': 'keyboard',
  'pane-set-1': 'stack', 'pane-set-2': 'stack', 'pane-set-3': 'stack', 'pane-set-4': 'stack', 'pane-set-5': 'stack',
  'pane-set-6': 'stack', 'pane-set-7': 'stack', 'pane-set-8': 'stack', 'pane-set-9': 'stack',
  'file-library': 'folder', 'file-library-workspace': 'folder-open', 'file-library-session': 'chat-circle',
  'file-library-all': 'folder', 'file-library-filter': 'magnifying-glass', 'file-library-favorites': 'star', attention: 'bell', schedule: 'clock', notepad: 'note-pencil',
  board: 'crop', 'board-capture-area': 'camera', 'board-capture-window': 'camera', 'board-capture-display': 'camera',
  'board-capture-lair-area': 'camera', 'board-capture-lair-screen': 'camera', 'board-record-web': 'video-camera',
  'board-capture-browser': 'camera', 'board-capture-browser-area': 'camera', 'board-record-area': 'video-camera',
  'board-record-window': 'video-camera', 'board-record-display': 'video-camera', 'board-new': 'plus', 'board-add-text': 'text-aa',
  'theme-light': 'sun', 'theme-dark': 'moon', 'theme-system': 'circle-half-tilt', 'theme-custom-off': 'palette',
  'theme-custom-next': 'paint-brush', 'theme-custom-undo': 'arrow-counter-clockwise', 'style-main': 'layout', 'style-line': 'rows',
  'files-folder-view': 'folder', 'files-package-view': 'package', 'status-bar': 'chart-bar', 'open-resources': 'cpu',
  'md-change-next': 'arrow-down', 'md-change-previous': 'arrow-up', 'md-change-marks': 'file-text',
  'zoom-in': 'magnifying-glass-plus', 'zoom-out': 'magnifying-glass-minus', 'zoom-reset': 'corners-in',
  'project-changes': 'git-branch', 'project-files': 'folder', 'project-search': 'magnifying-glass', 'project-scripts': 'play',
  'project-browser': 'globe', 'project-sources': 'tree-structure', 'issue-start': 'github-logo', terminal: 'terminal-window',
  'terminal-claude': 'terminal-window', 'terminal-codex': 'terminal-window', 'terminal-grok': 'terminal-window',
  settings: 'gear-six', 'keyboard-shortcuts': 'keyboard', 'keyboard-cheatsheet': 'keyboard', 'settings-assistant': 'sparkle',
  'settings-general': 'gear-six', 'check-local-providers': 'arrows-clockwise', 'settings-engines': 'sparkle',
  'settings-mcp': 'puzzle-piece', 'settings-skills': 'puzzle-piece', 'settings-conversation': 'chat-circle',
  'settings-delegation': 'flow-arrow', 'settings-workspace': 'folder', 'settings-terminal': 'terminal-window',
  'settings-speech': 'microphone', 'settings-remote': 'monitor', 'settings-notify': 'bell', 'notify-os-on': 'bell',
  'notify-os-off': 'bell-slash', 'settings-data': 'package', 'settings-compare': 'arrows-clockwise', 'ui-language': 'translate', 'remote-connect': 'arrow-square-out',
  'remote-popover': 'info', 'open-work-window': 'arrow-square-out', backup: 'database', restore: 'arrow-counter-clockwise',
  'import-lair': 'download-simple', diagnostics: 'wrench', 'remote-backup': 'database', 'remote-restore': 'arrow-counter-clockwise',
  'remote-import': 'download-simple', 'remote-restart': 'arrows-clockwise', 'remote-diagnostics': 'wrench',
  'remote-logs': 'download-simple', 'open-start-guide': 'book-open', 'log-folder': 'folder-open', quit: 'power', restart: 'arrows-clockwise',
};

export const commandSlot = (id: CommandId) => 'cmd-' + id.replace('.', '-');
export const PALETTE_SLOTS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(PALETTE_GROUPS.map(group => ['cmd-group-' + group, groups[group]])),
  'cmd-back': 'caret-left', 'cmd-more': 'caret-right', 'cmd-check': 'check', 'cmd-stop-recording': 'stop',
  'cmd-switch-chat': 'chat-circle', 'cmd-switch-set': 'stack', 'cmd-legacy': 'squares-four',
  ...Object.fromEntries(Object.entries(commands).map(([id, icon]) => [commandSlot(id as CommandId), icon])),
};
