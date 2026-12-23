// Background video row under Settings > General > Advanced with first frame, file name and size, choose, remove and opacity controls.
// Receive snapshots via update from settings-theme-list.ts and clean up together without a separate subscription.
// Preview opacity locally during dragging and save once on release (change). Only local windows can select new video files.
// The shared row menu (right-click, Shift+F10 or long press) offers only existing choose and remove actions.
import { themeAssetUrl } from '../logic/theme-values.js';
import { THEME_BG_DEFAULT, THEME_BG_OPACITY, THEME_LIMITS, type ThemeResult, type ThemeSnapshot } from '../shared/theme-catalog.js';
import { t } from '../shared/i18n/settings.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { toast } from './modals.js';
import { checkVideoOpacity, sendTheme,themeApi, themeErrorText } from './theme-actions.js';
import { node } from './util.js';
import { isWebClient } from './web-notify.js';

const MIB = 1024 * 1024;
const percent = (opacity: number): number => Math.round(opacity * 100);

export interface ThemeVideoRow {
  /** Sync the row from the theme list snapshot. Do nothing if unchanged. */
  update(snapshot: ThemeSnapshot): void;
  /** Unregister menus, remove handlers and clear the row. */
  dispose(): void;
}

function button(label: string): HTMLButtonElement {
  const el = node('button', 'btn btn-ghost', label);
  el.type = 'button';
  return el;
}

export function wireThemeVideoRow(row: HTMLElement): ThemeVideoRow {
  const label = node('div', 'sp-label');
  const desc = node('span', 'sp-desc');
  label.append(node('span', 'cv-name', t('settings.themeVideo.title')), desc);

  const body = node('div', 'sv-theme-video');
  const thumb = node('div', 'sv-theme-video-thumb');
  const poster = node('img');
  poster.alt = '';
  const noPoster = node('span', '', t('settings.themeVideo.noneThumb'));
  thumb.append(poster, noPoster);
  const info = node('div', 'sv-theme-video-info');
  const name = node('span', 'sv-theme-video-name');
  const size = node('span', 'sp-desc');
  const actions = node('div', 'sv-theme-video-actions');
  const pick = button(t('settings.themeVideo.pick'));
  const clear = button(t('settings.themeVideo.remove'));
  actions.append(pick, clear);
  info.append(name, size, actions);
  body.append(thumb, info);

  const strength = node('label', 'sv-theme-video-strength');
  const range = node('input');
  range.type = 'range';
  range.min = String(percent(THEME_BG_OPACITY.min));
  range.max = String(percent(THEME_BG_OPACITY.windowMax));
  range.step = String(percent(THEME_BG_OPACITY.step));
  const output = node('output');
  strength.append(node('span', '', t('settings.themeVideo.strength')), range, output);

  row.append(label, body, strength);
  row.hidden = false;

  let alive = true;
  let busy = false;
  let latest: ThemeSnapshot | null = null;
  let drawn = '';

  const canPick = (): boolean => Boolean(themeApi()?.pickThemeVideo) && !isWebClient() && window.lair.remote.mode !== 'remote';
  const windowBg = () => latest?.current?.backgrounds.window;
  const savedOpacity = (): number => windowBg()?.opacity ?? THEME_BG_DEFAULT.opacity;
  /** Update unsaved opacity on #app for the window image layer and video. */
  const preview = (opacity: number): void => { document.getElementById('app')?.style.setProperty('--bg-window-opacity', String(opacity)); };
  const showStrength = (value: number): void => {
    range.value = String(value);
    output.textContent = `${value}%`;
  };
  /** Revert unsaved opacity in both preview and slider on failure. */
  const restore = (): void => {
    if (!windowBg()?.video) return;
    preview(savedOpacity());
    if (alive) showStrength(percent(savedOpacity()));
  };
  const setBusy = (value: boolean): void => {
    busy = value;
    pick.disabled = value;
    clear.disabled = value;
  };

  const draw = (): void => {
    const current = latest?.current;
    const bg = windowBg();
    const video = bg?.video;
    const pickable = canPick();
    const image = video && current && bg?.image ? themeAssetUrl('img', bg.image, current.id, isWebClient()) : '';
    const signature = JSON.stringify([current?.id ?? null, video?.file ?? null, video?.name ?? null, video?.bytes ?? null, image, video ? savedOpacity() : null, pickable]);
    if (signature === drawn) return;
    drawn = signature;
    closeContextMenuIn(row);
    desc.textContent = pickable
      ? `${t('settings.themeVideo.desc', { mib: THEME_LIMITS.videoFileBytes / MIB })} ${t('settings.themeVideo.motionNote')}`
      : t('settings.themeVideo.webDesc');
    if (image) { if (poster.getAttribute('src') !== image) poster.src = image; } else poster.removeAttribute('src');
    poster.hidden = !image;
    noPoster.hidden = Boolean(image);
    name.textContent = video ? video.name : t('settings.themeVideo.none');
    size.textContent = video ? t('settings.themeVideo.size', { mib: (video.bytes / MIB).toFixed(1) }) : '';
    size.hidden = !video;
    pick.hidden = !pickable;
    clear.hidden = !video;
    strength.hidden = !video;
    if (video) showStrength(percent(savedOpacity()));
  };

  const choose = async (): Promise<void> => {
    const api = themeApi();
    if (busy || !api?.pickThemeVideo || !canPick()) return;
    setBusy(true);
    try {
      let result: ThemeResult;
      try { result = await api.pickThemeVideo(); } catch { result = { ok: false, code: 'internal' }; }
      if (!result.ok) {
        if (result.code !== 'cancelled') toast(themeErrorText(result.code, result.limit), 4000);
        return;
      }
      if (result.historyDropped) toast(t('settings.themeVideo.historyDropped', { count: result.historyDropped }), 6000);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (busy || !windowBg()?.video) return;
    setBusy(true);
    try {
      const result = await sendTheme({ op: 'background', scope: 'window', media: 'video', remove: true });
      toast(result.ok ? t('settings.themeVideo.removed') : themeErrorText(result.code, result.limit), 4000);
    } finally {
      setBusy(false);
    }
  };

  const onInput = (): void => {
    output.textContent = `${range.value}%`;
    preview(Number(range.value) / 100);
  };
  const onChange = async (): Promise<void> => {
    const snapshot = latest;
    if (!snapshot || !windowBg()?.video) return;
    const opacity = Number(range.value) / 100;
    const verdict = checkVideoOpacity(snapshot, opacity);
    if (!verdict.ok) {
      toast(verdict.max === null ? t('settings.themeVideo.contrastNone') : t('settings.themeVideo.contrast', { max: percent(verdict.max) }), 6000);
      restore();
      return;
    }
    const result = await sendTheme({ op: 'background', scope: 'window', media: 'video', opacity });
    if (result.ok) return;
    toast(themeErrorText(result.code, result.limit), 4000);
    restore();
  };
  const onPick = (): void => { void choose(); };
  const onRemove = (): void => { void remove(); };
  const onStrengthChange = (): void => { void onChange(); };
  pick.addEventListener('click', onPick);
  clear.addEventListener('click', onRemove);
  range.addEventListener('input', onInput);
  range.addEventListener('change', onStrengthChange);

  const stopMenu = registerContextMenu({
    selector: '#row-theme-video .sv-theme-video',
    longPress: true,
    build: (): MenuGroup[] | null => {
      const items: MenuGroup = [
        ...(canPick() ? [{ label: t('settings.themeVideo.pick'), icon: 'folder-open' as const, run: onPick }] : []),
        ...(windowBg()?.video ? [{ label: t('settings.themeVideo.remove'), icon: 'trash' as const, run: onRemove }] : []),
      ];
      return items.length ? [items] : null;
    },
  });

  return {
    update: snapshot => {
      if (!alive) return;
      latest = snapshot;
      draw();
    },
    dispose: () => {
      if (!alive) return;
      alive = false;
      stopMenu();
      pick.removeEventListener('click', onPick);
      clear.removeEventListener('click', onRemove);
      range.removeEventListener('input', onInput);
      range.removeEventListener('change', onStrengthChange);
      row.replaceChildren();
      row.hidden = true;
    },
  };
}
