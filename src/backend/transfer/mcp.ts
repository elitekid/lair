// Transfer only MCP server definitions. Never include secret values.
// Build fresh objects from explicitly allowed fields. Include only env and headers names. Omit cwd, auth (including clientSecret and OAuth tokens), tool rules, last test, source and engine application status.
// Use mcpSave validation and storage with enabled false and secret true for valueless env and headers to indicate required values.
// Avoid package.ts and requests.ts imports to prevent cycles.
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { McpEngineSet, McpServerConfig, McpServerInput } from '../../shared/contracts';
import { MCP_ENGINE_IDS } from '../../shared/mcp-engines';
import type { TransferApplyResult, TransferChoice, TransferFolderExcluded, TransferPreviewItem, TransferSelection } from '../../shared/requests/transfer';
import type { TransferManifest, TransferMcpServer } from '../../shared/requests/transfer-package';
import { projectOfScope, readMcpServers } from '../mcp-registry';
import type { createMcpRequests } from '../requests/mcp';
import { copyTitle } from './i18n';

/** Only the service dependencies needed for MCP transfers. */
export interface TransferMcpDeps {
  /** Current mcpServers settings, reread with readMcpServers. */
  servers(): unknown;
  projects(): ReadonlyArray<{ id: string; name: string }>;
  /** Reuse mcpSave validation and storage for name, slug and engine name collisions and server count limits. */
  mcp: Pick<ReturnType<typeof createMcpRequests>, 'mcpSave'>;
}

const MAX_LABEL = 40;

/* PATH lookup */

export interface CommandProbe {
  platform?: NodeJS.Platform;
  /** Default to this process's PATH. */
  path?: string;
  /** Windows only. Default to this process's PATHEXT or .COM;.EXE;.BAT;.CMD if absent. */
  pathext?: string;
  /** Check for an executable regular file. Replaceable in tests. */
  isExecutable?(path: string): boolean;
}

function executableOnDisk(platform: NodeJS.Platform): (path: string) => boolean {
  return path => {
    try {
      if (!statSync(path).isFile()) return false;
      if (platform !== 'win32') accessSync(path, constants.X_OK);
      return true;
    } catch { return false; }
  };
}

/**
 * Check stdio executables on the receiver. Test absolute paths directly with PATHEXT variants on Windows and search PATH for bare names.
 * Treat relative paths containing separators as valid because they depend on the working directory at runtime. Use only for warnings.
 */
export function commandFound(command: string, probe: CommandProbe = {}): boolean {
  const platform = probe.platform ?? process.platform;
  const api = platform === 'win32' ? win32 : posix;
  const check = probe.isExecutable ?? executableOnDisk(platform);
  const exts = platform === 'win32' ? (probe.pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => ext.toLowerCase()) : [];
  const variants = (path: string): string[] => platform === 'win32'
    ? [...(exts.some(ext => path.toLowerCase().endsWith(ext)) ? [path] : []), ...exts.map(ext => path + ext)] : [path];
  if (api.isAbsolute(command)) return variants(command).some(check);
  if (/[\\/]/.test(command)) return true;
  const path = probe.path ?? process.env.PATH ?? process.env.Path ?? '';
  return path.split(api.delimiter).some(dir => {
    const folder = dir.replace(/^"|"$/g, '');
    return folder !== '' && variants(api.join(folder, command)).some(check);
  });
}

/* Sender */

/** Build a package definition for one server by explicitly copying allowed fields. */
function definitionOf(server: McpServerConfig, projectName: string | undefined): TransferMcpServer {
  const transport: TransferMcpServer['transport'] = server.transport.kind === 'http'
    ? { kind: 'http', url: server.transport.url }
    : { kind: 'stdio', command: server.transport.command, args: [...server.transport.args] };
  return {
    label: server.label, slug: server.slug, transport,
    engines: Object.fromEntries(MCP_ENGINE_IDS.map(key => [key, server.engines[key] === true])),
    defaultPolicy: server.defaultPolicy,
    ...(server.confirmWrites === true ? { confirmWrites: true } : {}),
    ...(projectName ? { projectName } : {}),
    env: server.env.map(field => field.name), headers: server.headers.map(field => field.name),
  };
}

/** Detect token patterns including sk-, ghp_, Slack, GitHub and Bearer even within larger arguments such as 'Authorization: Bearer …'. */
const TOKEN_SHAPE = /\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\b[Bb]earer\s+\S{4,}/;
/** Secret-bearing argument names in flags or KEY=value assignments. */
const SECRET_NAME = /token|key|secret|passw(?:or)?d|auth|credential/i;

/**
 * Check for token-like values, secret flags in '--flag=value' or '--flag value' form and secret keys in 'KEY=value'.
 * Return only a boolean. Keep values inside this function.
 */
function hasSecretArg(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    if (TOKEN_SHAPE.test(arg)) return true;
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (!SECRET_NAME.test(name)) return false;
    if (eq > 0) return arg.length > eq + 1;
    const next = args[index + 1];
    return name.startsWith('-') && next !== undefined && next !== '' && !next.startsWith('-');
  });
}

/**
 * Collect definitions for selected server IDs. List 'server name: field name' in needsValue.
 * Exclude stdio servers flagged by hasSecretArg. Record only the server name and 'secret' in excluded, never the value.
 */
export function collectMcp(deps: Pick<TransferMcpDeps, 'servers' | 'projects'>, selection: Extract<TransferSelection, { kind: 'mcp' }>): { servers: TransferMcpServer[]; needsValue: string[]; excluded: TransferFolderExcluded[] } {
  const all = readMcpServers(deps.servers());
  const ids = [...new Set(selection.ids)];
  if (!ids.length) throw new Error('transfer-missing-server');
  const projects = deps.projects();
  const excluded: TransferFolderExcluded[] = [];
  const servers = ids.flatMap(id => {
    const server = all.find(item => item.id === id);
    if (!server) throw new Error('transfer-missing-server');
    if (server.transport.kind === 'stdio' && hasSecretArg(server.transport.args)) { excluded.push({ path: server.label, reason: 'secret' }); return []; }
    const projectId = projectOfScope(server.scope);
    return [definitionOf(server, projectId ? projects.find(project => project.id === projectId)?.name : undefined)];
  });
  if (!servers.length) throw new Error('transfer-invalid-mcp');
  return { servers, needsValue: servers.flatMap(server => [...server.env, ...server.headers].map(name => `${server.label}: ${name}`)), excluded };
}

/** Validate constraints beyond the schema. Throw on duplicate server names or slugs within a package. */
export function validateMcp(servers: readonly TransferMcpServer[]): void {
  const labels = new Set<string>();
  const slugs = new Set<string>();
  for (const server of servers) {
    if (labels.has(server.label) || slugs.has(server.slug)) throw new Error('transfer-invalid-mcp');
    labels.add(server.label);
    slugs.add(server.slug);
  }
}

/* Receiver assessment */

/** Compare definitions at their destination scope (matching project name or global). Ignore values, cwd, login and tool rules. */
function sameKey(server: { transport: TransferMcpServer['transport']; engines: Record<string, boolean>; defaultPolicy: string; confirmWrites?: boolean; env: readonly string[]; headers: readonly string[] }, scope: string): string {
  return JSON.stringify([
    server.transport.kind === 'http' ? ['http', server.transport.url] : ['stdio', server.transport.command, server.transport.args],
    MCP_ENGINE_IDS.filter(key => server.engines[key] === true), server.defaultPolicy, server.confirmWrites === true, scope,
    [...server.env].sort(), [...server.headers].sort(),
  ]);
}

/** Follow copyTitle ('<name> (from <computer>)'), shortening both names to fit 40 characters and appending a number for collisions. */
export function copyServerLabel(label: string, computer: string, language: string, taken: ReadonlySet<string>): string {
  const clip = (text: string, max: number) => [...text].slice(0, max).join('').trim();
  const machine = clip(computer, 12) || 'PC';
  const room = MAX_LABEL - [...copyTitle('', machine, language)].length;
  let name = copyTitle(clip(label, Math.max(1, room)), machine, language);
  for (let n = 2; taken.has(name) && n < 100; n++) name = copyTitle(`${clip(label, Math.max(1, room - String(n).length - 1))} ${n}`, machine, language);
  return name;
}

/**
 * Assess without writing. For matching names or slugs use identical (skip) or same-name (copy by default or skip) based on definitions. Otherwise use new (create or skip).
 * Add a nonblocking 'command-missing' warning when the receiver cannot find the stdio command on PATH.
 */
export function previewMcp(deps: Pick<TransferMcpDeps, 'servers' | 'projects'>, manifest: TransferManifest, language: string, probe?: CommandProbe): TransferPreviewItem[] {
  const local = readMcpServers(deps.servers());
  const projects = deps.projects();
  const localScope = (server: McpServerConfig): string => {
    const projectId = projectOfScope(server.scope);
    return projectId ? `project:${projects.find(project => project.id === projectId)?.name ?? ''}` : 'all';
  };
  const localKey = (server: McpServerConfig): string => sameKey({ ...server, env: server.env.map(field => field.name), headers: server.headers.map(field => field.name) }, localScope(server));
  // Reserve receiver server names, all original package names and copy names assigned to earlier rows.
  const labels = new Set([...local.map(server => server.label), ...(manifest.mcp ?? []).map(server => server.label)]);
  return (manifest.mcp ?? []).map((server, index): TransferPreviewItem => {
    const existing = local.find(item => item.label === server.label || item.slug === server.slug);
    const scope = server.projectName && projects.some(project => project.name === server.projectName) ? `project:${server.projectName}` : 'all';
    const base: TransferPreviewItem = { key: `mcp:${index}`, itemKind: 'mcp', title: server.label, bytes: 0, updatedAt: manifest.source.sentAt,
      state: 'new', defaultChoice: 'create', choices: ['create', 'skip'], copyTitle: server.label };
    let item: TransferPreviewItem = base;
    if (existing) {
      const present = { id: existing.id, title: existing.label, updatedAt: 0 };
      if (localKey(existing) === sameKey(server, scope)) item = { ...base, state: 'identical', defaultChoice: 'skip', choices: ['skip'], existing: present };
      else {
        const copy = copyServerLabel(server.label, manifest.source.computerName, language, labels);
        labels.add(copy);
        item = { ...base, state: 'same-name', defaultChoice: 'copy', choices: ['copy', 'skip'], existing: present, copyTitle: copy };
      }
    }
    return server.transport.kind === 'stdio' && item.state !== 'identical' && !commandFound(server.transport.command, probe) ? { ...item, warning: 'command-missing' } : item;
  });
}

/* Import */

export interface McpApplyInput {
  manifest: TransferManifest; items: TransferPreviewItem[]; selected: Map<string, TransferChoice>;
  deps: Pick<TransferMcpDeps, 'projects' | 'mcp'>;
}
export interface McpApplyResult { counts: TransferApplyResult['counts']; items: TransferApplyResult['items'] }

/**
 * Save assessed servers disabled with secret true and no env or header values to mark required input. Match projects by name or use global scope.
 * Omit auth and tool rules. Continue after individual failures.
 */
export function applyMcp(input: McpApplyInput): McpApplyResult {
  const result: McpApplyResult = { counts: { create: 0, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [] };
  const projects = input.deps.projects();
  for (const item of input.items) {
    const choice = input.selected.get(item.key) ?? item.defaultChoice;
    if (choice === 'skip') { result.counts.skip++; result.items.push({ key: item.key, choice, localId: null }); continue; }
    try {
      if (choice !== 'create' && choice !== 'copy') throw new Error('write-failed');
      const server = input.manifest.mcp![Number(item.key.slice(item.key.indexOf(':') + 1))];
      const project = server.projectName ? projects.find(value => value.name === server.projectName) : undefined;
      const id = randomUUID();
      const save: McpServerInput = {
        id, label: choice === 'copy' ? item.copyTitle : server.label, ...(choice === 'create' ? { slug: server.slug } : {}), enabled: false,
        transport: server.transport.kind === 'http' ? { kind: 'http', url: server.transport.url } : { kind: 'stdio', command: server.transport.command, args: [...server.transport.args] },
        env: server.env.map(name => ({ name, secret: true })), headers: server.headers.map(name => ({ name, secret: true })),
        scope: project ? { kind: 'project', projectId: project.id } : { kind: 'all' },
        engines: server.engines as unknown as McpEngineSet, defaultPolicy: server.defaultPolicy, confirmWrites: server.confirmWrites === true,
      };
      input.deps.mcp.mcpSave(save);
      result.counts[choice]++;
      result.items.push({ key: item.key, choice, localId: id });
    } catch {
      result.items.push({ key: item.key, choice, localId: null, errorCode: 'write-failed' });
    }
  }
  return result;
}
