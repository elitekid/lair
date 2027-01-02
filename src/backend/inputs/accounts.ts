// Validate 12 account, login and secret input requests. Schemas check shape via fits and readers build results.
import type { LocalServerAction } from '../../shared/requests/local-server';
import * as v from 'valibot';
import type { AppRequest, EngineId, ProviderConfig } from '../../shared/contracts';
import type { AccountAuthKind } from '../requests/account-auth';
import type { AccountStatusKind } from '../requests/account-status';
import type { AccountKind } from '../requests/accounts';
import { WireError, wire } from '../../shared/i18n/wire';
import { accountSchema, defaultOrAccountSchema, engineSchema, fits, idSchema, modelSchema, optionalAccountSchema, plainObjectSchema, type InputReaders } from './common';
import { MCP_OAUTH_KEY, MCP_OAUTH_SECRET_MAX_BYTES, MCP_SECRET_BAD_CHAR, MCP_SECRET_MAX_BYTES, screenMcpSecretKey } from '../../logic/mcp-secret-key';
import { MAX_PROVIDER_URL } from '../provider-accounts';

// Remote secret-store shares key format, value limits and UI key checks in src/logic/mcp-secret-key.ts with desktop secure storage.
const PROVIDER_KEY_MAX = 4096;
/** Empty strings delete. Limit environment and header values to 8 KB and OAuth to 16 KB. Exclude NUL and newlines. */
const validMcpSecretValue = (key: string, value: unknown): value is string => typeof value === 'string'
  && Buffer.byteLength(value, 'utf8') <= (MCP_OAUTH_KEY.test(key) ? MCP_OAUTH_SECRET_MAX_BYTES : MCP_SECRET_MAX_BYTES) && !MCP_SECRET_BAD_CHAR.test(value);
/** Empty keys delete. Otherwise trim to 1–4096 characters without controls, matching desktop cleanProviderKey. Return undefined for invalid keys. */
const cleanProviderKeyValue = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  if (value === '') return '';
  const key = value.trim();
  // eslint-disable-next-line no-control-regex
  return key && key.length <= PROVIDER_KEY_MAX && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(key) ? key : undefined;
};

type AccountsInputKind = AccountKind | AccountStatusKind | AccountAuthKind;

/** Account name length limit for creation and renaming. The handler trims and validates. */
const ACCOUNT_NAME_MAX = 200;

const accountNameSchema = v.pipe(v.string(), v.maxLength(ACCOUNT_NAME_MAX));

const engineRequestSchema = v.object({ engine: engineSchema });
const checkLimitsSchema = v.object({ engine: engineSchema, account: v.optional(accountSchema) });
const accountCreateSchema = v.object({ engine: engineSchema, name: accountNameSchema, provider: v.optional(plainObjectSchema) });
// Check length before entries and use every to skip sparse holes instead of v.array.
const providerModelsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length <= 64 && value.every(item => typeof item === 'string'));
const accountProviderUpdateSchema = v.object({ accountId: accountSchema, models: v.optional(providerModelsSchema), needsKey: v.optional(v.boolean()) });
const accountIdRequestSchema = v.object({ accountId: accountSchema });
const accountLoginSchema = v.object({
  accountId: accountSchema,
  action: v.picklist(['start', 'open', 'submit', 'cancel', 'dismiss', 'logout']),
  code: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});
const accountDeleteSchema = v.object({ accountId: accountSchema, replacement: v.optional(v.nullable(defaultOrAccountSchema)) });
const setDefaultAccountSchema = v.object({ engine: engineSchema, account: v.nullable(defaultOrAccountSchema) });
const accountRenameSchema = v.object({ engine: engineSchema, account: defaultOrAccountSchema, name: accountNameSchema });
const accountCreditUseSchema = v.object({ engine: engineSchema, account: defaultOrAccountSchema, on: v.boolean() });
const accountResetCreditSchema = v.object({ engine: engineSchema, account: defaultOrAccountSchema });
// Allow only the three engines supporting local provider accounts. The handler checks URLs via normalizeProviderUrl. Models follow modelSchema.
const localModelConnectSchema = v.object({
  engine: v.picklist(['claude', 'codex', 'grok']), baseUrl: v.optional(v.pipe(v.string(), v.maxLength(MAX_PROVIDER_URL))), model: modelSchema,
  name: v.optional(accountNameSchema), sessionId: v.optional(idSchema), account: v.optional(accountSchema),
});
// The discovery handler normalizes via normalizeLocalUrl and applies count limits. Check only shape and excessive array length here.
const localServerText = v.optional(v.pipe(v.string(), v.maxLength(256)));
const localServerRunSchema = v.object({ action: v.picklist(['install', 'start', 'stop', 'remove', 'add']), model: localServerText, repository: localServerText, file: localServerText,
  path: v.optional(v.pipe(v.string(), v.maxLength(4096))) });
const localServerFindSchema = v.object({ query: localServerText, repository: localServerText });
const localModelScanSchema = v.object({
  engine: v.picklist(['claude', 'codex', 'grok']),
  baseUrls: v.optional(v.custom<string[]>(value => Array.isArray(value) && value.length <= 64 && value.every(item => typeof item === 'string' && item.length <= MAX_PROVIDER_URL))),
  exact: v.optional(v.literal(true)),
});
const engineLoginRemoveSchema = v.object({ engine: engineSchema, replacement: optionalAccountSchema });
const engineLoginSchema = v.object({
  engine: engineSchema,
  action: v.picklist(['start', 'open', 'submit', 'cancel', 'dismiss', 'logout']),
  code: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});

export const ACCOUNTS_INPUTS = {
  'check-limits': r => {
    if (!fits(checkLimitsSchema, r)) return undefined;
    return { kind: 'check-limits', engine: r.engine as EngineId, ...(r.account ? { account: r.account as string } : {}) };
  },
  // The handler trims and validates additional account names.
  'account-create': r => {
    if (!fits(accountCreateSchema, r)) return undefined;
    // buildProviderConfig validates connection settings at creation.
    return { kind: 'account-create', engine: r.engine as EngineId, name: r.name as string, ...(r.provider !== undefined ? { provider: r.provider as ProviderConfig } : {}) };
  },
  'account-provider-update': r => {
    if (!fits(accountProviderUpdateSchema, r)) return undefined;
    return { kind: 'account-provider-update', accountId: r.accountId as string, ...(r.models !== undefined ? { models: r.models as string[] } : {}),
      ...(r.needsKey !== undefined ? { needsKey: r.needsKey as boolean } : {}) };
  },
  'account-provider-models': r => {
    if (!fits(accountIdRequestSchema, r)) return undefined;
    return { kind: 'account-provider-models', accountId: r.accountId as string };
  },
  'account-login': r => {
    if (!fits(accountLoginSchema, r)) return undefined;
    return { kind: 'account-login', accountId: r.accountId as string, action: r.action as Extract<AppRequest, { kind: 'account-login' }>['action'],
      ...(typeof r.code === 'string' ? { code: r.code } : {}) };
  },
  'account-delete': r => {
    if (!fits(accountDeleteSchema, r)) return undefined;
    return { kind: 'account-delete', accountId: r.accountId as string, ...(r.replacement !== undefined ? { replacement: r.replacement as 'default' | string | null } : {}) };
  },
  // For account management, 'default' means engine login and null means no default.
  'set-default-account': r => {
    if (!fits(setDefaultAccountSchema, r)) return undefined;
    return { kind: 'set-default-account', engine: r.engine as EngineId, account: r.account as 'default' | string | null };
  },
  'account-rename': r => {
    if (!fits(accountRenameSchema, r)) return undefined;
    return { kind: 'account-rename', engine: r.engine as EngineId, account: r.account as 'default' | string, name: r.name as string };
  },
  'account-credit-use': r => {
    if (!fits(accountCreditUseSchema, r)) return undefined;
    return { kind: 'account-credit-use', engine: r.engine as EngineId, account: r.account as 'default' | string, on: r.on as boolean };
  },
  'account-reset-credit': r => {
    if (!fits(accountResetCreditSchema, r)) return undefined;
    return { kind: 'account-reset-credit', engine: r.engine as EngineId, account: r.account as 'default' | string };
  },
  'local-model-connect': r => {
    if (!fits(localModelConnectSchema, r)) return undefined;
    return { kind: 'local-model-connect', engine: r.engine as 'claude' | 'codex' | 'grok', model: r.model as string,
      ...(r.baseUrl !== undefined ? { baseUrl: r.baseUrl as string } : {}), ...(r.name !== undefined ? { name: r.name as string } : {}), ...(r.sessionId !== undefined ? { sessionId: r.sessionId as string } : {}),
      ...(r.account !== undefined ? { account: r.account as string } : {}) };
  },
  'local-server-state': () => ({ kind: 'local-server-state' }),
  'local-server-run': r => {
    if (!fits(localServerRunSchema, r)) return undefined;
    return { kind: 'local-server-run', action: r.action as LocalServerAction, ...(r.model !== undefined ? { model: r.model as string } : {}),
      ...(r.repository !== undefined ? { repository: r.repository as string } : {}), ...(r.file !== undefined ? { file: r.file as string } : {}), ...(r.path !== undefined ? { path: r.path as string } : {}) };
  },
  'local-server-find': r => {
    if (!fits(localServerFindSchema, r)) return undefined;
    return { kind: 'local-server-find', ...(r.query !== undefined ? { query: r.query as string } : {}), ...(r.repository !== undefined ? { repository: r.repository as string } : {}) };
  },
  'local-model-scan': r => {
    if (!fits(localModelScanSchema, r)) return undefined;
    return { kind: 'local-model-scan', engine: r.engine as 'claude' | 'codex' | 'grok', ...(r.baseUrls !== undefined ? { baseUrls: r.baseUrls as string[] } : {}), ...(r.exact === true ? { exact: true as const } : {}) };
  },
  'engine-login-remove': r => {
    if (!fits(engineLoginRemoveSchema, r)) return undefined;
    return { kind: 'engine-login-remove', engine: r.engine as EngineId, ...(r.replacement !== undefined ? { replacement: r.replacement as string | null } : {}) };
  },
  'engine-login-restore': r => {
    if (!fits(engineRequestSchema, r)) return undefined;
    return { kind: 'engine-login-restore', engine: r.engine as EngineId };
  },
  'engine-login': r => {
    if (!fits(engineLoginSchema, r)) return undefined;
    return { kind: 'engine-login', engine: r.engine as EngineId, action: r.action as Extract<AppRequest, { kind: 'engine-login' }>['action'],
      ...(typeof r.code === 'string' ? { code: r.code } : {}) };
  },
  // Check secret shape only and omit values from generic errors. Check MCP before provider targets.
  'secret-store': r => {
    if (r.target === 'mcp' && screenMcpSecretKey(r.key) && validMcpSecretValue(r.key, r.value)) return { kind: 'secret-store', target: 'mcp', key: r.key, value: r.value };
    if (r.target === 'provider' && fits(accountSchema, r.accountId)) {
      const clean = cleanProviderKeyValue(r.value);
      if (clean !== undefined) return { kind: 'secret-store', target: 'provider', accountId: r.accountId as string, value: clean };
    }
    return undefined;
  },
} satisfies InputReaders<AccountsInputKind>;
