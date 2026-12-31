// Run a batch or program with browser_run.
// Each action uses all single-call checks for request lifetime, research mode, human control, external origins, risk approval and retry, and tab ownership.
// Lock tabs per step to avoid self-deadlock. Add no waits, timers or watchers between steps.
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { BROWSER_TOOL_TEXT } from '../shared/engine-text-browser';
import { BROWSER_RESULT_TEXT } from '../shared/engine-text-browser-results';
import type { BrowserOutcome } from '../shared/preview-agent';
import { runBrowserScript, STOP_ACCESS, type BrowserRunDeps } from './browser-script';
import { browserScriptGuide } from './browser-script-guide';
import type { AppTool } from './engine-contract';
import type { BrowserCallReply } from './browser-call-result';
import { BROWSER_RUN_STEP_LIMIT, browserToolShortName, browserTools, parseBrowserArgs, type BrowserToolSpec } from './browser-tools';

/** Exclude nested batches, tools with separate human confirmation and script execution whose results are masked by tool name in progress history. */
const BLOCKED: ReadonlySet<string> = new Set(['browser_run', 'browser_handoff', 'browser_fill_login', 'browser_fill_profile', 'browser_evaluate']);
/** Outcomes that allow continuation. Stop on dialogs, blocks, stale refs, cancellation, timeout, human control, approval requirements, denial or missing structured results. */
const CONTINUE: ReadonlySet<BrowserOutcome> = new Set(['done', 'navigated']);
/** First result line length in each step summary. */
const LINE_MAX = 200;
/** Validation-only placeholder for a tab ID supplied by the previous step. */
const TAB_PLACEHOLDER = 'pending-tab';

export type { BrowserRunDeps } from './browser-script';

interface RunStep { tool: string; op: BrowserToolSpec['op']; args: Record<string, unknown>; takesTab: boolean }

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0] ?? '';
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

/** Validate all browser_run arguments up front. Run steps in order while outcomes allow. Never retry stopped or timed-out steps. */
export async function runBrowserSteps(deps: BrowserRunDeps, input: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean; images?: Array<{ data: string; mimeType: string }> }> {
  const E = BROWSER_TOOL_TEXT;
  const R = BROWSER_RESULT_TEXT;
  const language = deps.language;
  const refuse = (text: string) => ({ text: input.code === undefined ? text : text + (deps.takeGuide?.() ?? ''), isError: true });
  const list = input.steps;
  if ((list === undefined) === (input.code === undefined)) return refuse(engineText(E.errRunChoice, language));
  const batchTab = typeof input.tabId === 'string' ? input.tabId : undefined;
  if (input.tabId !== undefined && (!batchTab || batchTab.length > 200)) return refuse(engineText(E.errRunTabId, language));
  if (input.code !== undefined) {
    if (typeof input.code !== 'string' || !input.code.trim()) return refuse(engineText(E.errRunCode, language));
    return runBrowserScript(deps, input.code, batchTab, signal);
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > BROWSER_RUN_STEP_LIMIT) return refuse(engineText(E.errRunSteps, language)(BROWSER_RUN_STEP_LIMIT));
  const specs = new Map<string, BrowserToolSpec>(browserTools(language).map(spec => [spec.name, spec]));
  const steps: RunStep[] = [];
  for (const [index, raw] of list.entries()) {
    const n = index + 1;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return refuse(engineText(E.errRunStepShape, language)(n));
    const entry = raw as Record<string, unknown>;
    const tool = typeof entry.tool === 'string' ? browserToolShortName(entry.tool.slice(0, 100)) : '';
    if (BLOCKED.has(tool)) return refuse(engineText(E.errRunToolBlocked, language)(n, tool));
    const spec = specs.get(tool);
    if (!spec || spec.op === 'run') return refuse(engineText(E.errRunToolUnknown, language)(n, tool));
    const given = entry.args ?? {};
    if (given === null || typeof given !== 'object' || Array.isArray(given)) return refuse(engineText(E.errRunArgsShape, language)(n));
    // Discard model-provided grants. Only the backend adds a grant after human approval.
    const args: Record<string, unknown> = { ...(given as Record<string, unknown>) };
    delete args.grant;
    const takesTab = Object.hasOwn((spec.inputSchema.properties ?? {}) as Record<string, unknown>, 'tabId');
    // Later steps may inherit a tab ID. Validate their shape with a placeholder and recheck the actual ID at execution.
    const probe = takesTab && args.tabId === undefined && (batchTab !== undefined || index > 0) ? { ...args, tabId: batchTab ?? TAB_PLACEHOLDER } : args;
    const parsed = parseBrowserArgs(spec.op, probe, language);
    if ('error' in parsed) return refuse(engineText(E.errRunArgs, language)(n, tool, parsed.error));
    steps.push({ tool, op: spec.op, args, takesTab });
  }
  const lines: string[] = [];
  const stepEvents: string[][] = [];
  let last: { n: number; tool: string; reply: BrowserCallReply } | undefined;
  let previousTab: string | undefined;
  let halted = false;
  let cancelled = false;
  let accessStop = 0;
  for (const [index, step] of steps.entries()) {
    const n = index + 1;
    if (signal.aborted) { cancelled = true; break; }
    // Fall back to the previous result's tab, then the batch tab, when a step omits its tab ID.
    const tabId = step.args.tabId === undefined ? previousTab ?? batchTab : undefined;
    const args = step.takesTab && tabId !== undefined ? { ...step.args, tabId } : step.args;
    const parsed = step.op === 'run' ? undefined : parseBrowserArgs(step.op, args, language);
    const reply: BrowserCallReply = !parsed ? refuse(engineText(E.errRunToolUnknown, language)(n, step.tool))
      : 'error' in parsed ? refuse(parsed.error) : await deps.call(step.tool, parsed.action, signal);
    lines.push(`${n}. ${step.tool}: ${firstLine(reply.text)}`);
    stepEvents.push((reply.state?.events ?? []).map(event => `   ${event}`));
    last = { n, tool: step.tool, reply };
    previousTab = reply.state?.tabId;
    // Decide solely from structured state. Stop on missing state because the outcome is unknown.
    if (!reply.state || !CONTINUE.has(reply.state.outcome)) { halted = true; break; }
    // Stop before clicks or typing on block, verification, login or rate limit screens. Continue for unknown access status.
    // The final step already reports access in its body. With no steps left, leave its outcome unchanged.
    if (reply.state.pageAccess && STOP_ACCESS.has(reply.state.pageAccess) && index < steps.length - 1) { halted = true; accessStop = n; break; }
  }
  const ran = last?.n ?? 0;
  const left = steps.length - ran;
  // Append event lines after iteration. Skip only the last executed step whose body already contains them.
  const summaries = lines.splice(0);
  for (const [index, summary] of summaries.entries()) lines.push(summary, ...(index < ran - 1 ? stepEvents[index] ?? [] : []));
  for (const [index, step] of steps.entries()) if (index >= ran) lines.push(`${index + 1}. ${step.tool}: ${engineText(R.runNotRun, language)}`);
  const head = cancelled ? engineText(R.runCancelled, language)(ran, left)
    : halted ? `${engineText(R.runStopped, language)(ran, left)}${accessStop ? `\n${engineText(E.runAccessStop, language)(accessStop)}` : ''}` : engineText(R.runDone, language)(steps.length);
  if (!last) return refuse([head, ...lines].join('\n'));
  // Include only the last executed step's full body and images. Combining and truncating read results could invalidate refs.
  const text = [head, ...lines, '', engineText(R.runLastBody, language)(last.n, last.tool), last.reply.text].join('\n');
  const failed = cancelled || halted || last.reply.isError === true;
  return { text, ...(failed ? { isError: true } : {}), ...(last.reply.images ? { images: last.reply.images } : {}) };
}

/** Connect preview browser tools to the single-call path. */
export function createBrowserAppTools(language: EngineLanguage, legacy: boolean, call: BrowserRunDeps['call']): AppTool[] {
  let guide = browserScriptGuide;
  const takeGuide = () => {
    const remaining = guide;
    guide = '';
    return remaining;
  };
  return browserTools(language).filter(spec => !legacy || !spec.since).map(spec => ({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema, deferLoading: spec.deferLoading,
    call: async (args: Record<string, unknown>, signal: AbortSignal) => {
      // browser_run uses the complete single-call path below for every step.
      if (spec.op === 'run') return runBrowserSteps({ language, call, takeGuide }, args, signal);
      const parsed = parseBrowserArgs(spec.op, args, language);
      if ('error' in parsed) return { text: parsed.error, isError: true };
      // Strip internal state from the model result.
      const reply = await call(spec.name, parsed.action, signal);
      delete reply.state;
      return reply;
    } }));
}
