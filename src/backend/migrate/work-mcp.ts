// Find MCP candidates in a scan row's folder, add selected servers to Lair and record the import in the ledger.
// Use narrow dependencies such as WorkMcpPort in place of service objects. Return codes only and keep values out of the ledger.
import { randomUUID } from 'node:crypto';
import type { McpImportCandidates, McpImportOutcome, McpServerConfig } from '../../shared/mcp-types';
import type { MigrateMcpImportRequest, MigrateMcpImportResult, MigrateMcpScanView, MigrateRunView, WorkScanRow } from '../../shared/requests/migrate';
import type { MigrateLedger } from '../store-migrate';

/** Five migration functions from the service's MCP request interface. */
export interface WorkMcpPort {
  mcpServerList(): readonly McpServerConfig[];
  mcpHasSecret(key: string): boolean;
  mcpRemove(id: string): void;
  mcpScanFolder(folder: string): Promise<McpImportCandidates>;
  /** Call onCommitted in the same turn as the server save. Skip it if nothing was added. */
  mcpImportFolder(keys: string[], folder: string, projectId: string | undefined, onCommitted: (results: McpImportOutcome[]) => void): Promise<McpImportOutcome[]>;
}

export interface WorkMcpDeps {
  lineOf(scanId: string, rowId: string): WorkScanRow | undefined;
  /** Ledger storage may throw after closing. */
  ledger(): MigrateLedger;
  mcp: WorkMcpPort;
  projectIdOfPath(path: string): string | undefined;
  /** Is undo running? */
  undoRunning(): boolean;
  /** Read the initial run snapshot from the ledger. */
  read(runId: string, offset: number): MigrateRunView;
}

/** Save post-import server settings for undo to detect later edits. Keep field order fixed for JSON.stringify comparisons. */
export function mcpBaseline(server: McpServerConfig): Record<string, unknown> {
  return {
    revision: server.revision, label: server.label, slug: server.slug, enabled: server.enabled, defaultPolicy: server.defaultPolicy, scope: server.scope,
    ...(server.auth ? { auth: server.auth } : {}), ...(server.confirmWrites ? { confirmWrites: server.confirmWrites } : {}),
  };
}

export function createWorkMcp(deps: WorkMcpDeps) {
  let importing = false;

  /** Ledger write errors leave import results intact. */
  const quiet = (work: () => void): void => { try { work(); } catch { /* Only history will lack this record. */ } };

  return {
    async scan(scanId: string, rowId: string): Promise<MigrateMcpScanView> {
      const line = deps.lineOf(scanId, rowId);
      if (!line) return { gone: true, candidates: [], problems: [] };
      return deps.mcp.mcpScanFolder(line.folder);
    },

    async importInto(request: MigrateMcpImportRequest): Promise<MigrateMcpImportResult> {
      if (deps.undoRunning() || importing) return { refused: 'busy' };
      const line = deps.lineOf(request.id, request.rowId);
      if (!line) return { refused: 'scan-gone' };
      importing = true;
      try {
        const folder = line.folder;
        const projectId = deps.projectIdOfPath(folder);
        const runId = randomUUID();
        let recorded = false;
        // Undo records written by onCommitted, keyed by seq. On secret storage failure rewrite with just the secret field list cleared.
        const undoBySeq = new Map<number, Record<string, unknown>>();
        // Write the ledger in the server save turn without await to keep records consistent if the app closes.
        const results = await deps.mcp.mcpImportFolder(request.keys, folder, projectId, committed => {
          recorded = true;
          quiet(() => {
            const ledger = deps.ledger();
            const startedAt = new Date().toISOString();
            ledger.insertRun({ id: runId, kind: 'mcp', startedAt, folders: 1 });
            const servers = deps.mcp.mcpServerList();
            committed.forEach((outcome, index) => {
              const seq = index + 1;
              quiet(() => {
                ledger.insertItem(runId, {
                  seq, kind: 'mcp', sourceRef: outcome.key,
                  detail: { folder, title: outcome.label ?? outcome.name, sourceKind: outcome.key.split(':')[0] },
                });
                if (outcome.result === 'imported') {
                  const server = outcome.serverId ? servers.find(item => item.id === outcome.serverId) : undefined;
                  const undo = server ? { created: true, baseline: mcpBaseline(server), secretKeys: outcome.secretKeys ?? [] } : undefined;
                  if (undo) undoBySeq.set(seq, undo);
                  ledger.completeItem(runId, seq, {
                    outcome: 'imported', ...(outcome.serverId ? { targetRef: outcome.serverId } : {}),
                    ...(undo ? { undo } : {}),
                  });
                } else if (outcome.result === 'already') {
                  ledger.completeItem(runId, seq, { outcome: 'already', ...(outcome.serverId ? { targetRef: outcome.serverId } : {}) });
                } else {
                  ledger.completeItem(runId, seq, { outcome: 'failed', ...(outcome.code ? { code: outcome.code } : {}) });
                }
              });
            });
            ledger.finishRun(runId, 'done', new Date().toISOString());
          });
        });
        if (!recorded) return { refused: 'none', results };
        // Mark failed secret writes for manual action. Clear the secret field list in undo so later user values cannot be mistaken for imports.
        quiet(() => {
          const ledger = deps.ledger();
          results.forEach((outcome, index) => {
            if (outcome.code !== 'mcp-secret-failed') return;
            const undo = undoBySeq.get(index + 1);
            quiet(() => ledger.completeItem(runId, index + 1, { outcome: 'needs_action', code: outcome.code, ...(undo ? { undo: { ...undo, secretKeys: [] } } : {}) }));
          });
        });
        return { run: deps.read(runId, 0), results };
      } finally { importing = false; }
    },

    running(): boolean { return importing; },
  };
}

export type WorkMcp = ReturnType<typeof createWorkMcp>;
