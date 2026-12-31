import type { WireText } from './i18n/wire';

export interface WorkspaceState {
  path: string | null;
  suggestedPath: string;
  pendingPath: string | null;
  restartRequired: boolean;
  problem?: string;
  problemI18n?: WireText;
  /** The app working directory lies inside the installation and may be deleted during upgrades. */
  insideApp?: boolean;
}
