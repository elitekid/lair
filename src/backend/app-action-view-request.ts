import { defaultAppActionBase } from './app-action-catalog';

/** Classify requests wrapped in app actions as view requests using the default app-action-catalog classification. */
export const isViewRequestKind = (kind: unknown): boolean => typeof kind === 'string'
  && defaultAppActionBase({ name: `request.${kind}`, channel: 'request', kind, params: { type: 'object', properties: {} } }) === 'read';
