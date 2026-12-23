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

/** Reader output channel. Batch 200 logins or 1000 cookies. */
export interface ImportSink {
  logins(items: ImportLogin[]): void;
  /** Wait for the main process acknowledgment. */
  cookies(items: ImportCookie[]): Promise<void>;
  skip(part: ImportPart, reason: BrowserImportSkip, count: number): void;
  phase(phase: BrowserImportPhase): void;
}

/** Coded reader failure. Keep values out of the message. */
export class ImportFailure extends Error {
  constructor(readonly code: BrowserImportError) { super(code); }
}

export interface ReadContext { platform: NodeJS.Platform; tempDir: string; sink: ImportSink }

// worker.ts uses the following module signatures.
export type DetectBrowsers = (platform: NodeJS.Platform, home: string, env: DetectEnv) => Promise<DetectedBrowser[]>;
/** Share one Chromium job key across passwords and cookies so permission is requested only once per job. */
export interface ChromiumKeyring { decrypt(value: Uint8Array): { ok: true; bytes: Buffer } | { ok: false; reason: 'undecryptable' | 'abe' | 'unknown-format' } }
export type ReadChromiumLogins = (browser: DetectedBrowser, profile: DetectedProfile, ctx: ReadContext) => Promise<void>;
export type ReadChromiumCookies = (browser: DetectedBrowser, profile: DetectedProfile, ctx: ReadContext) => Promise<void>;
/** Parse only. On error throw ImportFailure('primary-required' | 'primary-wrong' | 'unsupported'). */
export type OpenFirefoxKeys = (profile: DetectedProfile, primaryPassword: string | undefined, ctx: ReadContext) => Promise<FirefoxKeys>;
export interface FirefoxKeys { decrypt(base64: string): Buffer | null }
export type ReadFirefoxLogins = (profile: DetectedProfile, keys: FirefoxKeys, ctx: ReadContext) => Promise<void>;
export type ReadFirefoxCookies = (profile: DetectedProfile, ctx: ReadContext) => Promise<void>;
export type ReadPasswordFile = (path: string, ctx: ReadContext, expected?: FileIdentity) => Promise<void>;
/** Copy into tempDir and return the copy connection for closeDbCopy. Copy, open or validation errors raise ImportFailure('browser-running'). */
export type OpenDbCopy = (source: string, tempDir: string) => Promise<import('../../../backend/store-native').SessionDb>;
