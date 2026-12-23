// One context menu registration covers all completed composer attachment chips (.file-preview-item).
// Use existing preview and removal controls, show tabs for chips with source metadata and reread the current page for tab snapshots.
// Pending and failed chips lack data-attachment-id and cannot match completed actions. build synchronously looks up stored data only.
// composer.ts closes menus via closeContextMenuIn on list redraw. The registration also covers video groups (data-clip-id) and scene cards.
// attachment-clips.ts closes menus inside the scene board when rebuilding it.
import { t as composerText } from '../shared/i18n/composer.js';
import { sourceOf, tabListed, viewTab } from './composer-sources.js';
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';

export interface ChipMenuHost {
  /** Focused pane chat ID or undefined. */
  sessionId(): string | undefined;
  /** Reason a tab snapshot cannot be refreshed from the current page, empty if available. */
  rereadBlock(sessionId: string, attachmentId: string): string;
  reread(sessionId: string, attachmentId: string): void;
}

/** Return an unregister function. */
export function wireComposerChipMenu(host: ChipMenuHost): () => void {
  // Video capture groups reuse chip clicks to toggle scenes and the removal button to detach.
  const unwireClip = registerContextMenu({
    selector: '#file-preview .file-preview-item[data-clip-id]',
    build: element => {
      const toggle = element.querySelector<HTMLButtonElement>('.lair-clip-name');
      const removeButton = element.querySelector<HTMLButtonElement>('.remove-file');
      if (!toggle) return null;
      const open = toggle.getAttribute('aria-expanded') === 'true';
      const groups: MenuGroup[] = [[{ label: composerText(open ? 'composer.clip.menuCollapse' : 'composer.clip.menuExpand'), icon: open ? 'caret-up' : 'caret-down', run: () => toggle.click() }]];
      if (removeButton) groups.push([{
        label: composerText('composer.clip.menuRemove'), icon: 'x',
        disabled: removeButton.disabled ? composerText('composer.chipMenu.removeBlocked') : undefined,
        run: () => removeButton.click(),
      }]);
      return groups;
    },
  });
  // Scene cards use thumbnail clicks to enlarge and card buttons to remove or restore.
  const unwireFrame = registerContextMenu({
    selector: '#composer-attachments .lair-clip-pop .lair-clip-frame',
    build: element => {
      const thumb = element.querySelector<HTMLButtonElement>('.lair-clip-thumb');
      const toggle = element.querySelector<HTMLButtonElement>('.lair-clip-fx');
      const off = element.classList.contains('lair-clip-off');
      const groups: MenuGroup[] = [];
      if (thumb) groups.push([{ label: composerText('composer.clip.menuOpen'), icon: 'arrow-square-out', run: () => thumb.click() }]);
      if (toggle) groups.push([{
        label: composerText(off ? 'composer.clip.menuSceneRestore' : 'composer.clip.menuSceneRemove'), icon: off ? 'arrows-clockwise' : 'x',
        disabled: toggle.disabled ? composerText('composer.chipMenu.removeBlocked') : undefined,
        run: () => toggle.click(),
      }]);
      return groups.length ? groups : null;
    },
  });
  const unwireChip = registerContextMenu({
    selector: '#file-preview .file-preview-item[data-attachment-id]',
    build: element => {
      const attachmentId = (element as HTMLElement).dataset.attachmentId;
      const sessionId = host.sessionId();
      if (!attachmentId || !sessionId) return null;
      const openButton = element.querySelector<HTMLButtonElement>('.lair-file-preview-open');
      const removeButton = element.querySelector<HTMLButtonElement>('.remove-file');
      const basics: MenuItem[] = [];
      if (openButton) basics.push({ label: composerText('composer.chipMenu.open'), icon: 'eye', run: () => openButton.click() });
      if (removeButton) basics.push({
        label: composerText('composer.chipMenu.remove'), icon: 'x',
        disabled: removeButton.disabled ? composerText('composer.chipMenu.removeBlocked') : undefined,
        run: () => removeButton.click(),
      });
      const source = sourceOf(sessionId, attachmentId);
      const fromTab: MenuItem[] = [];
      if (source && tabListed(sessionId, source.tabId)) fromTab.push({ label: composerText('composer.chipMenu.showTab'), icon: 'globe', run: () => { viewTab(source.tabId); } });
      if (source?.kind === 'tab') {
        const why = host.rereadBlock(sessionId, attachmentId);
        fromTab.push({ label: composerText('composer.chipMenu.reread'), icon: 'arrows-clockwise',disabled: why || undefined, run: () => host.reread(sessionId, attachmentId) });
      }
      const groups: MenuGroup[] = [basics, fromTab].filter(group => group.length);
      return groups.length ? groups : null;
    },
  });
  return () => { unwireClip(); unwireFrame(); unwireChip(); };
}
