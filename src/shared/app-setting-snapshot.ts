// Basic settings inherited by Snapshot in contracts.ts and populated by appSettingViews in backend/requests/app-settings.ts.
import type { EngineEnabled } from './engine-release-data';
import type { ViewOptions } from './requests/view-options';

export interface AppSettingSnapshot {
  /** Allow AI restart and continuation by default. When disabled, the tool can only recommend it. */
  /** Disable output folders for source folder chats. outputFolderOff defaults to false and the UI displays !outputFolderOff. */
  outputFolderOff: boolean;
  /** Output and new worktree locations default to paths under the app working folder. */
  outputRoot?: string;
  worktreeRoot?: string;
  /** Resolved engine flags prefer saved values over defaults. Desktop, web and remote clients use this table without duplicating defaults. */
  engineEnabled: EngineEnabled;
  /** Sole UI source for view settings covering document change markers, chat opening and @ lists. */
  viewOptions: ViewOptions;
}
