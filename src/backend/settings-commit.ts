// Centralize settings commits including per-OS-user full access consent. Each module receives the same service function to edit a fresh copy and update memory only after successful persistence.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ENGINE_IDS, type EngineId } from '../shared/contracts';
import { bindDecisionSource, removeDecisionAccount, replaceDecisionAccounts,
  replaceDecisionSettings, updateDecisionAccount, type DecisionAccount } from './process-decision-state';
import { recoverySettingsOf, approvalConsentOf, type AppSettings, type SessionStore } from './store';

type Consent = NonNullable<AppSettings['approvalConsent']>;

/**
 * Also store initial full access consent outside app data per OS user to avoid prompting again across data directories for that account.
 * Use lair-shared under macOS ~/Library/Application Support, Windows %APPDATA%, or absolute XDG_CONFIG_HOME with ~/.config as fallback elsewhere.
 */
function consentFile(): string {
  // Development tests only. Start first-run tests with empty shared records while preserving HOME.
  const test = process.env.LAIR_NEXT_PACKAGED === '1' ? undefined : process.env.LAIR_NEXT_TEST_CONSENT_FILE;
  if (test && isAbsolute(test)) return test;
  const { APPDATA, XDG_CONFIG_HOME } = process.env;
  const base = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? APPDATA || join(homedir(), 'AppData', 'Roaming')
    : XDG_CONFIG_HOME && isAbsolute(XDG_CONFIG_HOME) ? XDG_CONFIG_HOME : join(homedir(), '.config');
  return join(base, 'lair-shared', 'approval-consent.json');
}

function readUserConsent(): Consent | undefined {
  try { return approvalConsentOf(JSON.parse(readFileSync(consentFile(), 'utf8'))); }
  catch { return undefined; }
}

/** Preserve readable records. On write failure keep consent local to this data directory without blocking settings persistence. */
export function keepUserConsent(consent: Consent): void {
  if (readUserConsent()) return;
  try {
    const file = consentFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.${process.pid}`, JSON.stringify(consent), { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  } catch (reason) { console.warn('approval consent: user record not saved', reason); }
}

/** Remove OS user consent when revoked in settings to prevent adoptUserConsent restoring it at next startup. */
export function forgetUserConsent(): void {
  try { rmSync(consentFile(), { force: true }); }
  catch (reason) { console.warn('approval consent: user record not removed', reason); }
}

/**
 * Import user consent at startup when loaded settings lack it.
 * Never promote data directory consent on startup alone because the directory might be someone else's backup.
 * Create a user record only on fresh local consent or explicit reselection of full access in an already consenting data directory.
 */
export function adoptUserConsent<T extends Pick<AppSettings, 'approvalConsent'>>(settings: T): T {
  if (settings.approvalConsent) return settings;
  const consent = readUserConsent();
  return consent ? { ...settings, approvalConsent: consent } : settings;
}

/**
 * Accept only saveSettings and settings read and replace functions. Keep memory unchanged if saving throws.
 * Limit each caller's edit draft to fields that module can modify.
 */
export function createSettingsCommit(store: Pick<SessionStore, 'saveSettings'>, read: () => AppSettings, replace: (next: AppSettings) => void) {
  return (edit: (next: AppSettings) => void): void => {
    const next: AppSettings = { ...read() };
    const consentNow = !read().approvalConsent;
    edit(next);
    store.saveSettings(next);
    replace(next);
    if (consentNow && next.approvalConsent) keepUserConsent(next.approvalConsent);
  };
}

type DecisionFields = Pick<AppSettings, 'accounts' | 'engineLogins' | 'scheduleDefault' | 'recovery' | 'delegation' | 'engineEnabled' | 'newChat'>;

// The storage format lacks versions. Number commits in process order.
export function createDecisionCommit(read: (engine: EngineId, id?: string) => DecisionAccount,
  lookup: (id: string) => EngineId | undefined) {
  bindDecisionSource(read, lookup);
  let revision = 0;
  return (next: DecisionFields, before?: DecisionFields): void => {
    const version = String(++revision);
    if (!before || next.accounts !== before.accounts || next.engineLogins !== before.engineLogins) {
      commitAccounts(next, before);
    }
    if (!before || next.recovery !== before.recovery || next.scheduleDefault !== before.scheduleDefault
      || next.delegation !== before.delegation || next.engineEnabled !== before.engineEnabled || next.newChat !== before.newChat) {
      replaceDecisionSettings(recoverySettingsOf(next.recovery), next.scheduleDefault?.engine, version);
    }
  };

  function commitAccounts(next: DecisionFields, before: DecisionFields | undefined): void {
    const rows = next.accounts ?? [];
    const old = before?.accounts ?? [];
    const changed = next.accounts !== before?.accounts;
    const append = rows.length === old.length + 1 && old.every((row, i) => rows[i] === row);
    const removed = old.length === rows.length + 1 ? old.findIndex((row, i) => rows[i] !== row) : -1;
    const deletion = removed >= 0 && rows.every((row, i) => row === old[i < removed ? i : i + 1]);
    const edited = rows.length === old.length ? rows.findIndex((row, i) => row !== old[i]) : -1;
    const singleEdit = edited >= 0 && rows[edited].id === old[edited].id && rows[edited].engine === old[edited].engine
      && rows.every((row, i) => i === edited || row === old[i]);
    if (!before || (changed && !append && !deletion && !singleEdit)) {
      replaceDecisionAccounts([...ENGINE_IDS.map(engine => read(engine)), ...rows.map(row => read(row.engine, row.id))]);
    } else {
      if (deletion) removeDecisionAccount(old[removed].engine, old[removed].id);
      else if (changed) {
        const i = append ? old.length : edited;
        const row = rows[i];
        updateDecisionAccount(read(row.engine, row.id));
      }
      for (const engine of ENGINE_IDS) {
        if (next.engineLogins?.[engine] !== before.engineLogins?.[engine]) updateDecisionAccount(read(engine));
      }
    }
  }
}
