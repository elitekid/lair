import type { FileIdentity } from './file-identity';
// Import worker protocol and module interfaces. Exclude values from logs and errors.
import type { BrowserImportError, BrowserImportFamily, BrowserImportPhase, BrowserImportProfile, BrowserImportSkip, BrowserImportSources } from '../../../shared/browser-import';

/** Raw source entry. The main process (job.ts) normalizes origins and applies vault rules. */
export interface ImportLogin { url: string; username: string; password: string; otpauth?: string }

/** Ready for Electron cookies.set. Only domain cookies specify domain. Missing expirationDate indicates a session cookie. */
export interface ImportCookie {
  url: string; name: string; value: string; path: string; domain?: string;
  secure: boolean; httpOnly: boolean; sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
  expirationDate?: number;
}

export type ImportPart = 'passwords' | 'cookies';

/** Main to worker. One process and one start message per job. Terminate the process to cancel. */
export type WorkerRequest =
  | { op: 'sources'; platform: NodeJS.Platform; home: string; env: DetectEnv }
  | {
    op: 'read'; platform: NodeJS.Platform; home: string; env: DetectEnv; tempDir: string;
    source: { kind: 'browser'; browserId: string; profileId: string } | { kind: 'file'; file: FileIdentity };
    passwords: boolean; cookies: boolean; primaryPassword?: string;
  };

/** Main acknowledges cookie batch insertion. The worker waits for acknowledgment before sending the next batch. */
export interface WorkerAck { t: 'ack' }

/** Worker to main. */
export type WorkerEvent =
  | { t: 'sources'; browsers: BrowserImportSources['browsers'] }
  | { t: 'phase'; phase: BrowserImportPhase }
  | { t: 'logins'; items: ImportLogin[] }
  | { t: 'cookies'; items: ImportCookie[] }
  | { t: 'skip'; part: ImportPart; reason: BrowserImportSkip; count: number }
  | { t: 'part-done'; part: ImportPart; error?: BrowserImportError }
  /** Fatal failure such as Firefox Primary Password, followed by termination. */
  | { t: 'fatal'; error: BrowserImportError }
  | { t: 'done' };

export interface DetectEnv { LOCALAPPDATA?: string; APPDATA?: string; XDG_CONFIG_HOME?: string }

/** Internal detected profile. The worker resolves the request ID again without accepting paths from the UI. */
export interface DetectedProfile extends BrowserImportProfile { path: string }

export interface DetectedBrowser {
  id: string; family: BrowserImportFamily; label: string;
  /** Chromium User Data directory or Firefox profile root. */
  root: string;
  profiles: DetectedProfile[];
  /** Optional Chromium macOS Keychain service name. */
  keychainService?: string;
  /** Chromium macOS Keychain account name if known. */
  keychainAccount?: string;
  /** Ordered Chromium Linux secret store application candidates. */
  secretApplications?: string[];
  /** Chromium Linux KWallet folder and entry names. */
  kwallet?: { folder: string; entry: string };
}
