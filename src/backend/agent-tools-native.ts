import { join } from 'node:path';

/** Cancel flag passed to file calls. */
export interface Stop { cancel(): void }

/** Skill copies, browser files and upload copies (native/agent-tools/skills.pruv, upload.pruv, browser-files.pruv). */
interface AgentFiles {
  PruvCancel: new () => Stop;
}
/** Shared rules, MCP settings and address masking (native/agent-tools/rules.pruv, mcp.pruv, display.pruv). */
interface AgentText {}

type AgentTools = AgentFiles & AgentText;
const FILES: (keyof AgentFiles)[] = ['PruvCancel'];
const TEXT: (keyof AgentText)[] = [];

let loaded: AgentTools | undefined;
/** Native agent tools module (native/agent-tools). Throw if missing or incompatible. No TypeScript fallback. */
export function agentTools(): AgentTools {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `agent-tools-${process.platform}-${process.arch}.node`);
  const api: AgentTools = require(file);
  if ([...FILES, ...TEXT].some(name => typeof api[name] !== 'function')) throw new Error(`Invalid agent-tools module ${file}`);
  return loaded = api;
}
