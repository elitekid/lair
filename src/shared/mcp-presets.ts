// App connection presets contain only official remote MCP URLs and OAuth defaults.
// URLs and scopes follow provider documentation, including Slack, Notion, Linear and Atlassian.
// The same sources cover Google Docs, Sheets, Slides and Chat,
// plus Sentry, Supabase, Todoist, Cloudflare and Webflow.
// Live connections and sign-in remain unverified because they require user accounts and clients.
import type { McpPresetId } from './contracts';

export type McpPresetStepKey =
  | 'engines.mcp.preset.step.googleBeta' | 'engines.mcp.preset.step.googleEnable' | 'engines.mcp.preset.step.googleAudience'
  | 'engines.mcp.preset.step.googleClient'
  | 'engines.mcp.preset.step.googleCredentials' | 'engines.mcp.preset.step.slackApp' | 'engines.mcp.preset.step.slackPkce'
  | 'engines.mcp.preset.step.slackRedirect' | 'engines.mcp.preset.step.notion'
  | 'engines.mcp.preset.step.linear' | 'engines.mcp.preset.step.atlassian' | 'engines.mcp.preset.step.signInOnly';
/** A link adds an Open button for the official console after the step text. */
export interface McpPresetStep { key: McpPresetStepKey; args?: Record<string, string>; link?: string }

export interface McpPreset {
  id: McpPresetId;
  label: string;
  /** For separate read-only and read/write presets, the UI appends engines.mcp.preset.access.* to the name. */
  access?: 'read' | 'write';
  /** Default slug for the engine-facing lair_<slug> name. Append a number on collision. */
  slug: string;
  url: string;
  /** Users must supply a client ID because automatic registration is unavailable. */
  needsClientId: boolean;
  /** Show the client secret field. Google desktop and web clients use a secret for token exchange. */
  clientSecret: 'none' | 'optional';
  redirectHost: '127.0.0.1' | 'localhost';
  scopes: string[];
  /** Fallback issuer when protected resource metadata is missing. */
  authServer?: string;
  /** Extra authorization parameters (access_type and prompt for Google refresh tokens). Require authServer to match the discovered issuer and preserve reserved names. */
  authParams?: Record<string, string>;
  /**
   * Logout revocation policy. local-only clears this app's tokens because Google revocation disconnects every connection for the client.
   * metadata requires a revocation_endpoint in authorization server metadata.
   */
  revoke: 'local-only' | 'metadata' | { url: string };
  /** Revocation instructions shown for local-only. */
  revokeHelp?: string;
  /** One preparation step per line. The UI renders engines.mcp.preset.step.* keys and arguments with t(). */
  steps: McpPresetStep[];
  /** Limit login to preset scopes, excluding discovered, previous and needScopes entries. */
  fixedScopes?: true;
  docs: string;
}

const googleSteps = (apis: string): McpPresetStep[] => [
  { key: 'engines.mcp.preset.step.googleBeta' },
  { key: 'engines.mcp.preset.step.googleEnable', args: { apis }, link: 'https://console.cloud.google.com/apis/library' },
  { key: 'engines.mcp.preset.step.googleAudience', link: 'https://console.cloud.google.com/auth/audience' },
  { key: 'engines.mcp.preset.step.googleClient', link: 'https://console.cloud.google.com/auth/clients' },
  { key: 'engines.mcp.preset.step.googleCredentials' },
];

const GOOGLE_AUTH_PARAMS = { access_type: 'offline', prompt: 'consent' };
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/';
const SIGN_IN_ONLY: McpPresetStep[] = [{ key: 'engines.mcp.preset.step.signInOnly' }];

export const MCP_PRESETS: McpPreset[] = [
  {
    id: 'gmail', label: 'Gmail', slug: 'gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose'],
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('gmail.googleapis.com, gmailmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
  },
  {
    id: 'google-drive', label: 'Google Drive', slug: 'gdrive', url: 'https://drivemcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file'],
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('drive.googleapis.com, drivemcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
  },
  {
    id: 'google-calendar', label: 'Google Calendar', slug: 'gcal', url: 'https://calendarmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.freebusy', 'https://www.googleapis.com/auth/calendar.events.readonly'],
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('calendar-json.googleapis.com, calendarmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
  },
  {
    id: 'slack', label: 'Slack', slug: 'slack', url: 'https://mcp.slack.com/mcp',
    needsClientId: true, clientSecret: 'none', redirectHost: 'localhost',
    scopes: ['search:read.public', 'search:read.private', 'search:read.mpim', 'search:read.im', 'chat:write', 'channels:history', 'groups:history', 'mpim:history', 'im:history'],
    revoke: { url: 'https://slack.com/api/auth.revoke' },
    steps: [{ key: 'engines.mcp.preset.step.slackApp' }, { key: 'engines.mcp.preset.step.slackPkce' }, { key: 'engines.mcp.preset.step.slackRedirect' }],
    docs: 'https://docs.slack.dev/ai/slack-mcp-server',
  },
  {
    id: 'notion', label: 'Notion', slug: 'notion', url: 'https://mcp.notion.com/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: [], revoke: 'metadata',
    steps: [{ key: 'engines.mcp.preset.step.notion' }],
    docs: 'https://developers.notion.com/guides/mcp/build-mcp-client',
  },
  {
    id: 'linear', label: 'Linear', access: 'read', slug: 'linear', url: 'https://mcp.linear.app/mcp/readonly',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: ['read'], revoke: 'metadata', fixedScopes: true,
    steps: [{ key: 'engines.mcp.preset.step.linear' }],
    docs: 'https://linear.app/docs/mcp',
  },
  {
    id: 'linear-write', label: 'Linear', access: 'write', slug: 'linearw', url: 'https://mcp.linear.app/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: ['read', 'write'], revoke: 'metadata', fixedScopes: true,
    steps: [{ key: 'engines.mcp.preset.step.linear' }],
    docs: 'https://linear.app/docs/mcp',
  },
  {
    id: 'atlassian', label: 'Atlassian', access: 'read', slug: 'atlassian', url: 'https://mcp.atlassian.com/v2/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: ['read:me', 'read:account', 'offline_access', 'read:jira:agent-interface', 'search:jira:agent-interface', 'read:confluence:agent-interface', 'search:confluence:agent-interface', 'search:rovo:agent-interface'], revoke: 'metadata', fixedScopes: true,
    steps: [{ key: 'engines.mcp.preset.step.atlassian' }],
    docs: 'https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/',
  },
  {
    id: 'atlassian-write', label: 'Atlassian', access: 'write', slug: 'atlassianw', url: 'https://mcp.atlassian.com/v2/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: ['read:me', 'read:account', 'offline_access', 'read:jira:agent-interface', 'search:jira:agent-interface', 'read:confluence:agent-interface', 'search:confluence:agent-interface', 'search:rovo:agent-interface', 'write:jira:agent-interface', 'write:confluence:agent-interface'], revoke: 'metadata', fixedScopes: true,
    steps: [{ key: 'engines.mcp.preset.step.atlassian' }],
    docs: 'https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/',
  },
  {
    id: 'google-docs', label: 'Google Docs', slug: 'gdocs', url: 'https://docsmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['drive.readonly', 'drive.file', 'documents.readonly', 'documents'].map(name => GOOGLE_SCOPE + name),
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('docs.googleapis.com, docsmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/docs/api/guides/configure-mcp-server',
  },
  {
    id: 'google-sheets', label: 'Google Sheets', slug: 'gsheets', url: 'https://sheetsmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['drive.readonly', 'drive.file', 'spreadsheets.readonly', 'spreadsheets'].map(name => GOOGLE_SCOPE + name),
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('sheets.googleapis.com, sheetsmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server',
  },
  {
    id: 'google-slides', label: 'Google Slides', slug: 'gslides', url: 'https://slidesmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['drive.readonly', 'drive.file', 'presentations.readonly', 'presentations'].map(name => GOOGLE_SCOPE + name),
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('slides.googleapis.com, slidesmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/slides/api/guides/configure-mcp-server',
  },
  {
    id: 'google-chat', label: 'Google Chat', access: 'read', slug: 'gchat', url: 'https://chatmcp.googleapis.com/mcp/v1',
    needsClientId: true, clientSecret: 'optional', redirectHost: 'localhost',
    scopes: ['chat.spaces.readonly', 'chat.memberships.readonly', 'chat.messages.readonly'].map(name => GOOGLE_SCOPE + name), fixedScopes: true,
    authServer: 'https://accounts.google.com', authParams: GOOGLE_AUTH_PARAMS, revoke: 'local-only', revokeHelp: 'https://myaccount.google.com/permissions',
    steps: googleSteps('chat.googleapis.com, chatmcp.googleapis.com'),
    docs: 'https://developers.google.com/workspace/chat/api/guides/configure-mcp-server',
  },
  {
    id: 'sentry', label: 'Sentry', slug: 'sentry', url: 'https://mcp.sentry.dev/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: [], revoke: 'metadata', steps: SIGN_IN_ONLY,
    docs: 'https://mcp.sentry.dev/',
  },
  {
    // Omit the read-only URL (?read_only=true) because mcp-registry rejects query strings in MCP URLs.
    id: 'supabase', label: 'Supabase', slug: 'supabase', url: 'https://mcp.supabase.com/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: [], revoke: 'metadata', steps: SIGN_IN_ONLY,
    docs: 'https://supabase.com/docs/guides/ai-tools/mcp',
  },
  {
    id: 'todoist', label: 'Todoist', slug: 'todoist', url: 'https://ai.todoist.net/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: 'localhost',
    scopes: [], revoke: 'metadata', steps: SIGN_IN_ONLY,
    docs: 'https://developer.todoist.com/api/v1/',
  },
  {
    id: 'cloudflare', label: 'Cloudflare', slug: 'cloudflare', url: 'https://mcp.cloudflare.com/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: [], revoke: 'metadata', steps: SIGN_IN_ONLY,
    docs: 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/',
  },
  {
    id: 'webflow', label: 'Webflow', slug: 'webflow', url: 'https://mcp.webflow.com/mcp',
    needsClientId: false, clientSecret: 'none', redirectHost: '127.0.0.1',
    scopes: [], revoke: 'metadata', steps: SIGN_IN_ONLY,
    docs: 'https://developers.webflow.com/mcp/reference/getting-started',
  },
];

export function mcpPreset(id: McpPresetId | undefined): McpPreset | undefined {
  return id ? MCP_PRESETS.find(item => item.id === id) : undefined;
}

/** Display name with a localized access suffix when present. t uses the engines dictionary. */
export function presetLabel(preset: McpPreset, t: (key: 'engines.mcp.preset.access.read' | 'engines.mcp.preset.access.write', args: { name: string }) => string): string {
  return preset.access ? t(preset.access === 'read' ? 'engines.mcp.preset.access.read' : 'engines.mcp.preset.access.write', { name: preset.label }) : preset.label;
}
