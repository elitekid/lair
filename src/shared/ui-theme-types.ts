// App theme and window closing setting types re-exported by contracts.ts.
import type { ConversationColorStrength, ConversationColorStyle } from './conversation-color';
import type { ThemeApplyList, ThemePackageExportResult, ThemePackageFailure, ThemePackageImportResult, ThemePackageInspectResult, ThemeRequest, ThemeResult, ThemeSnapshot } from './theme-catalog';

export type CloseMode = 'quit' | 'background';
export interface CloseBehavior { mode: CloseMode }

/** App theme selection. System follows the OS theme. */
export type UiThemePreference = 'system' | 'light' | 'dark';
export type UiStyle = 'main' | 'line';

/** Conversation color style and background intensity for this view. Preserve assigned conversation colors. */
export interface ConvColorDisplay { style: ConversationColorStyle; strength: ConversationColorStrength }

export interface UiThemeState { preference: UiThemePreference; effective: 'light' | 'dark'; style: UiStyle; convColor: ConvColorDisplay }

/** Device theme persists across host switches. */
export interface UiThemeBridge {
  get(): Promise<UiThemeState>;
  set(preference: UiThemePreference): Promise<UiThemeState>;
  /** View style (main or line) stored separately from brightness with shared change notifications. */
  setStyle(style: UiStyle): Promise<UiThemeState>;
  /** Conversation color style for this view sent via lair:set-ui-theme. */
  setConvColor(display: ConvColorDisplay): Promise<UiThemeState>;
  /** Fires on selection changes or OS theme changes in system mode. */
  onChange(listener: (theme: UiThemeState) => void): () => void;
  /** Custom themes and target backgrounds. Read a snapshot, write via a single request and receive updated snapshots by broadcast. */
  custom?: {
    /** Fixed active theme variables passed by the main process at window creation. Null if disabled, oversized or unreadable. Use read and broadcasts then. */
    readonly initial: ThemeApplyList | null;
    /**
     * options.themeId requests a one-time snapshot treating that theme as current without changing the active or remembered web theme.
     * Unknown IDs return the active theme. Check active for a match because older bridges ignore arguments.
     */
    read(options?: { themeId?: string }): Promise<ThemeSnapshot>;
    request(request: ThemeRequest): Promise<ThemeResult>;
    exportThemeFile?(themeId: string, source?: 'local' | 'host'): Promise<ThemePackageExportResult>;
    inspectThemeFile?(): Promise<ThemePackageInspectResult>;
    importThemeFile?(packageId: string, name?: string): Promise<ThemePackageImportResult>;
    discardThemeImport?(packageId: string): Promise<{ ok: true } | ThemePackageFailure>;
    /**
     * Pick a window video for the active theme. When disabled, create a theme only on success. Success returns video, image and snapshot.
     * Failures include cancelled, unavailable (web or remote), not-video, video-too-large, theme-changed and too-large (theme or themes limit).
     */
    pickThemeVideo?(): Promise<ThemeResult>;
    onChange(listener: (snapshot: ThemeSnapshot) => void): () => void;
  };
}

/**
 * Extra window.lair.themeWrite helper outside LairBridge, exposed by src/desktop/preload.ts and used by src/renderer/theme-actions.ts.
 * Uses the same preload-owned installed font check as public custom.request and adds only the screen command deadline in local epoch ms.
 */
export interface ThemeWriteBridge {
  request(request: ThemeRequest, deadline?: number): Promise<ThemeResult>;
}
