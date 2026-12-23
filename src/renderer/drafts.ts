import type { Draft } from '../shared/contracts.js';
import { t as composerText } from '../shared/i18n/composer.js';

const SAVE_DELAY_MS = 400;
const MAX_SAVE_DELAY_MS = 2000;

interface State extends Draft {
  savedText: string;
  error: string;
  saving: Promise<void> | null;
  scheduled?: { since: number; timer: ReturnType<typeof setTimeout> };
  attempt?: Draft;
  /** Text exceeded the limit so saving was skipped. */
  tooLong?: boolean;
  /** Attempt whose response may have been lost after a non-conflict failure. */
  lost?: Draft;
  /** Latest draft saved first by another device. Suspend saving until the user chooses import or keep mine. */
  conflict?: Draft;
}

export const DRAFT_MAX = 50_000;
export const draftTooLongMessage = (count: number): string => composerText('composer.draft.tooLong', { count: count.toLocaleString('en-US'), max: DRAFT_MAX.toLocaleString('en-US') });
class TooLongError extends Error {}

const CONFLICT = /LAIR_DRAFT_CONFLICT:(\{.*\})\s*$/;
export const draftConflictMessage = (): string => composerText('composer.draft.conflict');

function conflictOf(reason: unknown): Draft | null {
  const match = CONFLICT.exec(reason instanceof Error ? reason.message : String(reason));
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]) as Draft;
    return typeof value.text === 'string' && Number.isSafeInteger(value.revision) ? value : null;
  } catch { return null; }
}

export class Drafts {
  private states = new Map<string, State>();
  private deleting = new Set<string>();
  constructor(private save: (id: string, text: string, revision: number) => Promise<Draft>, private changed: () => void) {}

  get(id: string) { return this.states.get(id); }
  dirty(id: string) {
    const state = this.get(id);
    // A possible lost response requires a confirmation save even when text matches saved text.
    return Boolean(state && (state.text !== state.savedText || state.attempt || state.lost || state.conflict));
  }
  /** All draft IDs with unsaved text. Count retained text even for conversations deleted elsewhere and missing from the list. */
  unsavedIds(): string[] { return [...this.states.keys()].filter(id => this.dirty(id)); }
  hasUnsaved() { return [...this.states.keys()].some(id => this.dirty(id)); }
  isDeleting(id: string) { return this.deleting.has(id); }

  async deleteSessions<T extends { ids: string[] }>(ids: string[], remove: () => Promise<T>): Promise<T> {
    for (const id of ids) this.deleting.add(id);
    this.changed();
    try {
      for (const id of ids) if (this.dirty(id)) await this.flush(id);
      const result = await remove();
      for (const id of result.ids) this.clearState(id);
      return result;
    } finally {
      for (const id of ids) this.deleting.delete(id);
      this.changed();
    }
  }
  private clearState(id: string) {
    clearTimeout(this.get(id)?.scheduled?.timer);
    this.states.delete(id);
  }
  /** Clear deleted conversation drafts to remove lingering unsaved warnings. */
  forget(id: string) {
    this.clearState(id);
    this.changed();
  }

  receive(id: string, draft: Draft) {
    const state = this.get(id);
    if (state && draft.revision < state.revision) return;
    if (state?.saving || this.dirty(id)) {
      // A version containing our save with a lost reply is no conflict. Accept it and continue saving current text. Pending saves make the same check on conflict.
      if (state?.lost && draft.revision > state.lost.revision && draft.text === state.lost.text) {
        if (!state.saving) {
          state.revision = draft.revision; state.savedText = draft.text; state.lost = undefined; state.attempt = undefined;
          void this.flush(id).catch(() => {});
          this.changed();
        }
        return;
      }
      // Offer a conflict banner if another device saved a newer draft while typing. For identical text just advance the version.
      if (state && draft.revision > state.revision) {
        // If the latest version matches current text, it supersedes any previous lost-response attempt. Clear that too.
        if (draft.text === state.text) { state.revision = draft.revision; state.savedText = draft.text; state.attempt = undefined; state.conflict = undefined; state.lost = undefined; state.error = ''; }
        else state.conflict = draft;
        if (state.conflict || !this.dirty(id)) this.cancelScheduled(state);
        this.changed();
      } else if (state && !state.saving && !state.conflict && state.error && draft.revision === state.revision) {
        // Retry unsaved offline text on reconnect with the same version so it reaches the host without more typing.
        void this.flush(id).catch(() => {});
      }
      return;
    }
    this.states.set(id, { ...draft, savedText: draft.text, error: '', saving: null });
  }

  edit(id: string, text: string) {
    if (this.isDeleting(id)) return;
    const state = this.get(id);
    if (!state) throw new Error(composerText('composer.draft.notLoaded'));
    const wasDirty = this.dirty(id);
    state.text = text;
    state.tooLong = text.length > DRAFT_MAX;
    // Wait for conflict resolution before saving to avoid repeated rejection of the same old version.
    if (state.conflict) return;
    const dirty = this.dirty(id);
    const since = state.scheduled?.since ?? performance.now();
    this.cancelScheduled(state);
    if (dirty) {
      const scheduled = {
        since,
        timer: setTimeout(async () => {
          try {
            await state.saving;
            if (this.get(id) !== state || state.scheduled !== scheduled) return;
            this.cancelScheduled(state);
            await this.savePending(id, state);
          } catch {
            // savePending reports errors and conflicts. Skip automatic retries on the same schedule.
            if (state.scheduled === scheduled) this.cancelScheduled(state);
          }
        }, Math.min(SAVE_DELAY_MS, Math.max(0, since + MAX_SAVE_DELAY_MS - performance.now()))),
      };
      state.scheduled = scheduled;
    } else {
      state.error = '';
    }
    if (wasDirty !== dirty) this.changed();
  }

  private cancelScheduled(state: State) {
    clearTimeout(state.scheduled?.timer);
    state.scheduled = undefined;
  }

  /** Expedite only saves awaiting timers for conversations leaving the screen. */
  flushScheduled(id: string | undefined) {
    if (id && this.get(id)?.scheduled) void this.flush(id).catch(() => {});
  }

  /** Import discards local text and loads the latest draft. */
  takeLatest(id: string) {
    const state = this.get(id);
    if (!state?.conflict || state.saving) return;
    this.states.set(id, { ...state.conflict, savedText: state.conflict.text, error: '', saving: null });
    this.changed();
  }

  /** Keep mine saves local text again against the latest version. */
  keepMine(id: string) {
    const state = this.get(id);
    if (!state?.conflict || state.saving) return;
    state.revision = state.conflict.revision;
    state.savedText = state.conflict.text;
    state.attempt = undefined;
    state.conflict = undefined;
    void this.flush(id).catch(() => {});
  }

  async flush(id: string): Promise<void> {
    const state = this.get(id);
    if (!state) throw new Error(composerText('composer.draft.notLoaded'));
    while (this.get(id) === state) {
      this.cancelScheduled(state);
      await this.savePending(id, state);
      if (!this.dirty(id)) return;
    }
  }

  private async savePending(id: string, state: State): Promise<void> {
    if (state.saving) return state.saving;
    if (state.conflict) throw new Error(draftConflictMessage());
    if (!this.dirty(id)) {
      // On returning to saved text clear length and failure flags and report clean state even without saving (e.g. keep mine).
      state.tooLong = false; state.error = '';
      this.changed();
      return;
    }
    state.error = '';
    const operation = Promise.resolve().then(async () => {
      while (this.get(id) === state && !state.scheduled && !state.conflict && this.dirty(id)) {
        // Skip saving overlong text.
        if (!state.attempt && state.text.length > DRAFT_MAX) {
          state.tooLong = true;
          state.error = '';
          state.attempt = undefined;
          throw new TooLongError(draftTooLongMessage(state.text.length));
        }
        state.tooLong = false;
        const attempt = state.attempt || { text: state.text, revision: state.revision };
        state.attempt = attempt;
        let saved: Draft;
        try {
          saved = await this.save(id, attempt.text, attempt.revision);
        } catch (reason) {
          const latest = conflictOf(reason);
          const lost = state.lost;
          if (latest && lost && latest.text === lost.text && latest.revision > lost.revision) {
            // The earlier save succeeded despite losing its reply. Accept that version and continue saving.
            state.revision = latest.revision;
            state.savedText = latest.text;
            state.lost = undefined;
            state.attempt = undefined;
            continue;
          }
          throw reason;
        }
        state.revision = saved.revision;
        state.savedText = saved.text;
        state.attempt = undefined;
        state.lost = undefined;
      }
    }).catch(reason => {
      if (reason instanceof TooLongError) throw reason;
      const latest = conflictOf(reason);
      if (latest) {
        // Avoid repeating an attempt against a stale version. Resume saving after a banner choice.
        state.attempt = undefined;
        state.lost = undefined;
        state.conflict = latest;
        state.error = '';
        throw new Error(draftConflictMessage());
      }
      // Track possible lost responses separately and use the latest text on the next save.
      state.lost = state.attempt ?? state.lost;
      state.attempt = undefined;
      state.error = reason instanceof Error ? reason.message : String(reason);
      throw reason;
    }).finally(() => { state.saving = null; this.changed(); });
    state.saving = operation;
    this.changed();
    return operation;
  }

  async flushAll() {
    await Promise.all(this.unsavedIds().map(id => this.flush(id)));
  }
}
