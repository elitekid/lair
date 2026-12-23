// Local provider checks.
// localProviderHandlers accesses service state only through narrow deps callbacks without importing the service or runtime.
import { LOCAL_PROVIDER_DEFAULTS, type LocalProviderView, type Snapshot } from '../../shared/contracts';
import { checkLocalProviders } from '../local-providers';
import { setLocalProviderViews } from '../acp/local-state';
import { wire, wireOf } from '../../shared/i18n/wire';
import { assertLocalModelsPublic } from '../engine-switch';
import { message } from './common';
import type { AppSettings } from '../store';
import type { AppRequestHandlers } from './types';

/** Call service-supplied arrow functions on demand. */
export interface LocalProviderRequestsDeps {
  /** Read-only settings.localProviders. */
  localProviders(): AppSettings['localProviders'];
  /** Persist providers and put the store.saveLocalProviders result into memory. */
  saveLocalProviders(providers: AppSettings['localProviders']): void;
  /** Current engineRequests.pendingCheck('opencode'), or undefined. */
  pendingOpencodeCheck(): Promise<void> | undefined;
  /** Recheck via engineRequests.checkEngine('opencode'). */
  checkOpencode(): Promise<void>;
  /** Log only the message via reportError. */
  reportError(text: string): void;
  /** Whether the service is closing. */
  closing(): boolean;
  /** Notify via changed() without arguments. */
  changed(): void;
  /** Current snapshot() without arguments. */
  snapshot(): Snapshot;
}

export function createLocalProviderRequests(deps: LocalProviderRequestsDeps) {
  let localProviderViews: LocalProviderView[] = [];
  let localProviderGeneration = 0;
  let localProviderAbort: AbortController | undefined;

  /** Discard late provider results and recheck OpenCode models against the latest list. */
  async function refreshLocalProviders(): Promise<void> {
    const generation = ++localProviderGeneration;
    localProviderAbort?.abort();
    const controller = new AbortController();
    localProviderAbort = controller;
    const providers = deps.localProviders() ?? [...LOCAL_PROVIDER_DEFAULTS];
    localProviderViews = providers.map(provider => ({ ...provider, state: 'checking', models: [] }));
    deps.changed();
    try {
      const views = await checkLocalProviders(providers, controller.signal);
      if (generation !== localProviderGeneration || deps.closing()) return;
      localProviderViews = views;
      setLocalProviderViews(views);
      // Wait for checks using previous providers to finish before checking the new list.
      await deps.pendingOpencodeCheck();
      if (generation !== localProviderGeneration || deps.closing()) return;
      // Successful checks already notified on completion. Notify here only for rejection or failure.
      let checked = true;
      await deps.checkOpencode().catch(error => { checked = false; deps.reportError(message(error)); });
      if (!checked && generation === localProviderGeneration && !deps.closing()) deps.changed();
    } catch (error) {
      if (generation !== localProviderGeneration || controller.signal.aborted || deps.closing()) return;
      localProviderViews = providers.map(provider => ({ ...provider, state: 'error', models: [], detail: `공급처를 확인하지 못했습니다. ${message(error)}`,
        detailI18n: wireOf(error) ?? wire('wireEngine.local.refreshFailed', { reason: message(error) }) }));
      setLocalProviderViews(localProviderViews);
      deps.changed();
      throw error;
    } finally {
      if (generation === localProviderGeneration) localProviderAbort = undefined;
    }
  }

  return {
    /** Current localProviders.providers status views. */
    views(): LocalProviderView[] { return localProviderViews; },
    /** Recheck providers and OpenCode at startup and for both requests. */
    refresh: refreshLocalProviders,
    /** Advance the generation and abort active checks at shutdown. */
    abortForClose(): void {
      localProviderGeneration++;
      localProviderAbort?.abort();
    },
    /** Save the list (null restores defaults), recheck and return current state. */
    async save(providers: AppSettings['localProviders']): Promise<Snapshot> {
      deps.saveLocalProviders(providers);
      await refreshLocalProviders();
      return deps.snapshot();
    },
    /** Recheck providers and return current state. */
    async check(): Promise<Snapshot> {
      await refreshLocalProviders();
      return deps.snapshot();
    },
  };
}

export type LocalProviderRequests = ReturnType<typeof createLocalProviderRequests>;

/** Request kinds matching localProviderHandlers entries. */
export type LocalProviderKind = 'set-local-providers' | 'check-local-providers';

export function localProviderHandlers(x: LocalProviderRequests): AppRequestHandlers<LocalProviderKind> {
  return {
    'set-local-providers': request => { assertLocalModelsPublic(); return x.save(request.providers); },
    'check-local-providers': () => { assertLocalModelsPublic(); return x.check(); },
  };
}
