// Render sources, mail and result files beneath completed folderless replies by reading the body structure without modifying model output.
import type { Session, Turn } from '../shared/contracts.js';
import { replySources } from './reply-sources.js';
import { replyMails } from './reply-mail.js';
import { REPLY_IMAGE_LIMIT } from '../shared/local-images.js';
import { producedPaths, replyFiles, type ReplyFilesDeps } from './reply-files.js';

export type { ReplyFilesDeps };

/**
 * Build rows from completed reply content and its turn, returning null when empty. The caller filters for folderless conversations and completed replies.
 * Collapse images already rendered in the body into a thumbnail row in the result card. Pass rendered [data-local-image] separately because folder conversations have null content.
 * Empty bodies have null content and may show only a result file card. files provides limited open, menu and enlargement functions from chat.ts.
 */
export function replyExtras(session: Session, turn: Turn, content: HTMLElement | null, files: ReplyFilesDeps, rendered: HTMLElement | null = content): HTMLElement | null {
  const drawn = rendered ? Array.from(rendered.querySelectorAll<HTMLElement>('[data-local-image]')).slice(0, REPLY_IMAGE_LIMIT).map(span => span.dataset.localImage ?? '').filter(src => src && !/^[\\/]{2}/.test(src)) : [];
  const rows = [
    content ? replyMails(content) : null,
    replyFiles({ sessionId: session.id, turnId: turn.id, prompt: turn.prompt, paths: producedPaths(turn), drawn, base: session.projectPath }, files),
    content ? replySources(content, `${session.id}:${turn.id}`) : null,
  ].filter((row): row is HTMLElement => row !== null);
  if (!rows.length) return null;
  const wrap = document.createElement('div');
  wrap.className = 'reply-extras';
  wrap.dataset.role = 'reply-extras';
  wrap.append(...rows);
  return wrap;
}
