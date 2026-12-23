// Shared domain handler types without service or runtime imports.
import type { AppRequest, AppRequestResult, SentFrom } from '../../shared/contracts';

/** Read-only runtime request fields accepting envelope.request from runtime.ts directly. */
export type DomainRequest = Readonly<Record<string, unknown>>;

/** Handlers by kind return synchronous results directly and promises for asynchronous work. */
export type DomainHandlers<K extends string> = Record<K, (request: DomainRequest) => unknown>;

/**
 * Handlers for app requests validated by handleRequestCore. DomainHandlers receives direct runtime requests separately.
 * The gateway supplies temporary session visibility as the third argument tempVisible from handleRequestCore.
 * The fourth argument caller is the envelope's sentFrom. The app action bridge supplies the calling session and request via 'ai' only for schedule-save, schedule-finish and schedule-action.
 * The gateway strips matching fields from request bodies and model arguments. UI and remote calls bypassing the bridge lack via 'ai' for these requests.
 */
export type AppRequestHandlers<K extends AppRequest['kind']> = { readonly [P in K]: (request: Extract<AppRequest, { kind: P }>, remote: boolean, tempVisible: boolean, caller?: SentFrom) => AppRequestResult | Promise<AppRequestResult> };

/** Check table membership and narrow the request kind so later handleRequestCore branches exclude handled kinds. */
export const inAppRequests = <K extends AppRequest['kind']>(table: AppRequestHandlers<K>, request: AppRequest): request is Extract<AppRequest, { kind: K }> => Object.hasOwn(table, request.kind);
