// Expose script tabs to AI browser tools only for listing, reading and capture by conversations in the same workspace.
// Only task scripts (task-ops.ts) operate tabs. IDs use 'task-' plus the full schedule ID. Accept legacy eight-character prefixes only when unique.
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall, BrowserResult } from '../../shared/preview-agent';
import { redactAgentText, redactAgentTitle, redactAgentUrl } from './net-redact';
import { pageAccessOf } from './page-access';
import { READ_OUTPUT_BYTES, SHOT_BYTES, SHOT_LONG_SIDE, SHOT_THUMB_SIDE } from './read-limits';
import { taskLeases } from './task-frames';
import type { TaskLease } from './task-lease';

const PREFIX = 'task-';

const idOf = (scheduleId: string): string => PREFIX + scheduleId;
const SHORT_ID = PREFIX.length + 8;
export const isTaskTabId = (tabId: string): boolean => tabId.startsWith(PREFIX);

function usable(call: BrowserCall): Array<[string, TaskLease]> {
  return [...taskLeases()].filter(([, lease]) => lease.folder === call.folder && !lease.closed && !lease.view.webContents.isDestroyed());
}

const cut = (text: string): string => Buffer.byteLength(text) <= READ_OUTPUT_BYTES ? text
  : Buffer.from(text).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '');

/** Task rows appended to browser_list, or empty if none. */
export function taskTabLines(call: BrowserCall): string {
  return usable(call).map(([id, lease]) => {
    const wc = lease.view.webContents;
    return `${idOf(id)} · ${redactAgentUrl(wc.getURL())} · ${redactAgentTitle(wc.getTitle()) || engineText(RT.untitled, call.language)} · ${engineText(RT.taskTab, call.language)}`; // Redact before truncating.
  }).join('\n');
}

/** Handle calls whose tabId denotes a task tab. */
export async function answerTaskTab(call: BrowserCall, tabId: string): Promise<BrowserResult> {
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId };
  const open = usable(call);
  // Prefer full IDs. Accept legacy eight-character prefixes only for a unique match.
  const short = tabId.length === SHORT_ID ? open.filter(([id]) => idOf(id).startsWith(tabId)) : [];
  const found = (open.find(([id]) => idOf(id) === tabId) ?? (short.length === 1 ? short[0] : undefined))?.[1];
  if (!found) return { ...base, outcome: 'refused', text: engineText(RT.taskTabGone, call.language) };
  const op = call.action.op;
  if (op !== 'read' && op !== 'screenshot') return { ...base, outcome: 'refused', text: engineText(RT.taskTabReadOnly, call.language) };
  const wc = found.view.webContents;
  const page = { url: redactAgentUrl(wc.getURL()), title: redactAgentTitle(wc.getTitle()), newErrors: 0 };
  // Task tabs lack HTTP request history. Check DOM access via page-access.ts once per read or capture.
  const access = await pageAccessOf({ evaluate: expression => wc.executeJavaScript(expression, false) });
  const verdict = access ? { pageAccess: access } : {};
  if (op === 'read') {
    let body = '';
    try { body = String(await wc.executeJavaScript('document.body ? document.body.innerText : ""', false)); } catch { body = ''; }
    return { ...base, outcome: 'done', page, ...verdict, text: cut(`${page.url}\n${page.title}\n\n${redactAgentText(body)}`) };
  }
  const captured = await wc.capturePage();
  if (captured.isEmpty()) return { ...base, outcome: 'refused', text: engineText(RT.emptyCapture, call.language) };
  const fit = (image: Electron.NativeImage, side: number): Electron.NativeImage => {
    const { width, height } = image.getSize();
    const long = Math.max(width, height);
    return long <= side ? image : image.resize({ width: Math.max(1, Math.round(width * side / long)), height: Math.max(1, Math.round(height * side / long)), quality: 'best' });
  };
  const current = fit(captured, SHOT_LONG_SIDE);
  let jpeg: Buffer = Buffer.alloc(0);
  for (const quality of [80, 60, 40, 25]) { jpeg = current.toJPEG(quality); if (jpeg.length <= SHOT_BYTES) break; }
  if (jpeg.length > SHOT_BYTES) return { ...base, outcome: 'refused', text: engineText(RT.captureTooBig, call.language) };
  const size = current.getSize();
  return { ...base, outcome: 'done', page, ...verdict, text: engineText(RT.shotTaken, call.language)(size.width, size.height, Math.ceil(jpeg.length / 1024), ''),
    image: { data: jpeg.toString('base64'), width: size.width, height: size.height, thumb: fit(current, SHOT_THUMB_SIDE).toJPEG(70).toString('base64') } };
}
