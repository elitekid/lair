// Shared pure functions and link helpers detect local file paths in Markdown replies and question cards.
// Pass matches unchanged to the backend, which independently verifies their presence in the request text.

/** short is a narrower reading of the same start, used when path itself turns out to open nothing. */
export interface PathSpan { start: number; end: number; path: string; short?: string }

/** Punctuation stripped from the end of a path. A closing bracket the path itself opened stays, as in report(1). */
const TAIL_PUNCT = /[.,;:!?)\]}」』"'>]/;
const OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/** Non-ASCII suffixes like Korean particles following ASCII extensions belong to surrounding prose. */
const NON_ASCII_TAIL = /(?<![^\x00-\x7f])[^\x00-\x7f]+$/;
/** Trailing :line, :line:column, :line-line, #Lline or #Lline-Lline */
const LINE_TAIL = /(?:(?::\d+(?:-\d+)?){1,2}|#L\d+(?:-L?\d+)?)$/;
/** Require start of text, whitespace, an opening bracket or a quote before paths to avoid matching parts of URLs or relative paths. */
// Split at commas, ideographic commas and semicolons to avoid merging /a/b.md,/c/d.md into one link.
const ABSOLUTE = /(?<![^\s(\[{<"'\u201c\u2018\u300c\u300e])(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\s"'<>|*?`,;\u3001\uff0c]*/g;
/**
 * Absolute paths through spaced directories such as /Users/a/Lair Outputs/Run One/x.html allow four words per directory followed immediately by a separator
 * to avoid swallowing prose between paths like /a/b.md and /c/d.md.
 */
const SPACED = /^(?:[A-Za-z]:[\\/]|~[\\/]|\/)(?:[^\s\\/"'<>|*?`,;\u3001\uff0c]+(?: [^\s\\/"'<>|*?`,;\u3001\uff0c]+){0,3}[\\/])+[^\s"'<>|*?`,;\u3001\uff0c]*/;
/** A filename like foo.md within a spaced folder component indicates an earlier path end. Exclude .js to accommodate dotted directory names like Node.js and v1.beta. */
const FILE_EXT = /\.(?:md|txt|html?|css|jsx|tsx?|json|ya?ml|png|jpe?g|gif|webp|svg|pdf|csv|log|py|sh|toml|rs|go|java|c|h|cpp|zip|mp[34]|docx?|xlsx?|pptx?)$/i;
const ROOTED = /^(?:[A-Za-z]:[\\/]|~[\\/]|\/|file:\/\/)/;
/** Extensions besides FILE_EXT that make a name without folders a path. Other dotted words such as process.env stay text. */
const BARE_EXT = /\.(?:[mc]?js|pruv|swift|kt|rb|php|sql|xml|mdx|vue|svelte)$/i;
/** Names joined by separators, without spaces: src/renderer. */
const RELATIVE_FOLDER = /^[^\\/\s]+(?:[\\/][^\\/\s]+)+$/;
/** A non-ASCII tail after an ASCII name is prose. Right after a separator it may be a folder name, so only a lone particle is cut there. */
const FOLDER_PROSE_TAIL = /(?<=[\x21-\x2e\x30-\x5b\x5d-\x7e])[^\x00-\x7f]+$|(?<=[\\/])(?:에|에서|의|로|으로|는|은|를|을|에는|에도|안에|아래)$/;
/**
 * Reject network locations (//host/…, \\server\share\… and file://host/…) because opening them on Windows would connect the backend to that host.
 * The backend separately rejects the same forms.
 */
const NETWORK = /^(?:[\\/]{2}|file:\/\/(?!\/|localhost\/))/i;
/**
 * Exclude relative paths beginning with domains like github.com/u/r.git or docs.python.org. To distinguish extensions like README.md and package.json,
 * check only common top-level domains.
 */
const DOMAIN_HEAD = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|io|dev|ai|co|kr|jp|cn|uk|de|app|gov|edu|info|xyz)(?:[\\/]|$)/i;
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
/**
 * One unbroken word of prose that may hold a relative path such as src/a.ts. Every match succeeds and takes the whole word,
 * so a long word is read once; the separator is looked for afterwards.
 */
const RELATIVE_WORD = /(?<![^\s(\[{<"'\u201c\u2018\u300c\u300e])[^\s"'<>|*?`,;:\u3001\uff0c\\/~(\[{][^\s"'<>|*?`,;:\u3001\uff0c]*/g;
const RELATIVE_HEAD = /^[^\\/]+(?:[\\/][^\\/]+)+/;
/** No written path is longer. Longer runs are left as text, which also bounds the work spent on one. */
const PATH_MAX = 4096;
/** One more word of a file name with spaces, such as the report in "final report.pdf". */
const NAME_WORD = /^ [^\s\\/"'<>|*?`,;\u3001\uff0c]+/;
const NAME_WORDS = 6;
/** One word that may name a file or folder of the working folder, such as README or docs. */
const BARE_NAME = /^(?=[^\p{L}]*\p{L})[\p{L}\p{N}_-]{2,64}$/u;

function trimPunct(value: string): string {
  let end = value.length;
  let counts: Map<string, number> | undefined;
  while (end > 0 && TAIL_PUNCT.test(value[end - 1])) {
    const close = value[end - 1];
    const open = OPENERS[close];
    if (open) {
      // Count once. Each stripped closing bracket lowers its own count.
      if (!counts) { counts = new Map(); for (const ch of value.slice(0, end)) if ('()[]{}'.includes(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1); }
      if ((counts.get(open) ?? 0) >= (counts.get(close) ?? 0)) break;
      counts.set(close, counts.get(close)! - 1);
    }
    end -= 1;
  }
  return value.slice(0, end);
}

/** Apply the prose tail rule, punctuation and line numbers until nothing changes. */
function trimWith(value: string, prose: RegExp | null): string {
  let text = value;
  for (;;) {
    const next = trimPunct(prose ? text.replace(prose, '') : text).replace(LINE_TAIL, '');
    if (next === text) return text;
    text = next;
  }
}

const trimTail = (value: string): string => trimWith(value, NON_ASCII_TAIL);

/** Does the final component have a 1–8 character ASCII alphanumeric extension with at least one letter to exclude numbers like 3.12? */
function hasExtension(path: string): boolean {
  const segment = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const match = /^.+\.([A-Za-z0-9]{1,8})$/.exec(segment);
  return Boolean(match && /[A-Za-z]/.test(match[1]));
}

/**
 * May a path without a file extension name a folder? It ends with a separator, is a full path below the first level
 * or a relative path of several names. Whether it exists is checked before it is drawn as a link.
 */
function folderShaped(path: string): boolean {
  if (/[^\\/][\\/]$/.test(path)) return true;
  if (path.startsWith('/')) return path.slice(1).includes('/');
  return ROOTED.test(path) || RELATIVE_FOLDER.test(path);
}

const trimFolder = (value: string): string => trimWith(value, FOLDER_PROSE_TAIL);

/** A written path without the prose around it: a file name when it has an extension, otherwise a folder. */
function cleanPath(raw: string): string {
  const file = trimTail(raw);
  return hasExtension(file) ? file : trimFolder(raw);
}

/** May this prose match be drawn as a link? Require another directory because single components after a leading slash like /2.5 or /s.t often represent prose. */
const spanPath = (path: string): boolean => path.length >= 3 && !NETWORK.test(path) && (hasExtension(path) || folderShaped(path))
  && !(path.startsWith('/') && !path.slice(1).includes('/'));

/**
 * A longer reading of the path at start: through folders with spaces, a file name with spaces, or a folder name ending in non-ASCII text.
 * It is a guess, so the shorter path stays as the fallback and only what exists is linked.
 */
function longerPath(text: string, start: number, raw: string, path: string): string {
  const sample = text.slice(start, start + 4096);
  const eol = sample.search(/[\r\n]/);
  const line = eol < 0 ? sample : sample.slice(0, eol);
  let stem = raw;
  let longer = '';
  if (line[raw.length] === ' ') {
    const next = raw.length + 1;
    const spaced = line.includes('/', next) || line.includes('\\', next) ? SPACED.exec(line) : null;
    const found = spaced ? cleanPath(spaced[0]) : '';
    if (spaced && found.length > path.length && /\s/.test(found) && (hasExtension(found) || !hasExtension(path))
      && !found.split(/[\\/]/).slice(0, -1).some(part => part.includes(' ') && part.split(' ').some(word => FILE_EXT.test(word.replace(LINE_TAIL, ''))))) {
      longer = found;
      stem = spaced[0];
    }
    // A sentence end closes the path, so words after it belong to the next sentence.
    if (!hasExtension(longer || path) && !/[.:!?]$/.test(stem)) {
      let end = stem.length;
      for (let words = 0; words < NAME_WORDS; words += 1) {
        const word = NAME_WORD.exec(line.slice(end));
        if (!word) break;
        end += word[0].length;
        const named = trimTail(line.slice(0, end));
        if (hasExtension(named) && (FILE_EXT.test(named) || BARE_EXT.test(named))) return named;
      }
    }
  }
  if (longer || hasExtension(path)) return longer;
  const whole = trimWith(raw, null);
  return whole.length > path.length ? whole : '';
}

/** Relative file paths such as src/a.ts outside the absolute paths already found. */
function relativeSpans(text: string, taken: readonly PathSpan[]): PathSpan[] {
  const spans: PathSpan[] = [];
  let at = 0;
  for (const match of text.matchAll(RELATIVE_WORD)) {
    const start = match.index ?? 0;
    const word = match[0].length > PATH_MAX ? undefined : RELATIVE_HEAD.exec(match[0])?.[0];
    if (!word) continue;
    while (at < taken.length && taken[at].end <= start) at += 1;
    const path = trimTail(word);
    if (!hasExtension(path) || !(FILE_EXT.test(path) || BARE_EXT.test(path)) || DOMAIN_HEAD.test(path) || path.includes('${') || /^[-$]/.test(path)) continue;
    if (at < taken.length && taken[at].start < start + path.length) continue;
    spans.push({ start, end: start + path.length, path });
  }
  return spans;
}

/**
 * Absolute paths in prose include /a/b.ext on macOS and Linux, C:\a\b.ext or C:/a/b.ext on Windows and ~/a/b.ext.
 * Relative paths count only with a known file extension.
 */
export function findReplyPaths(text: string): PathSpan[] {
  const spans: PathSpan[] = [];
  if (!text || text.length > 200_000) return spans;
  let covered = 0;
  for (const match of text.matchAll(ABSOLUTE)) {
    const start = match.index ?? 0;
    if (start < covered || match[0].length > PATH_MAX) continue;
    const path = cleanPath(match[0]);
    const long = longerPath(text, start, match[0], path);
    const chosen = long && spanPath(long) ? long : path;
    if (!spanPath(chosen)) continue;
    covered = start + chosen.length;
    spans.push({ start, end: covered, path: chosen, ...(chosen !== path && spanPath(path) ? { short: path } : {}) });
  }
  if (!text.includes('/') && !text.includes('\\')) return spans;
  const relative = relativeSpans(text, spans);
  return relative.length ? [...spans, ...relative].sort((a, b) => a.start - b.start) : spans;
}

/**
 * If the entire inline code span is a path, return its link path without trailing :line. Otherwise return null.
 * Allow relative paths like src/a.ts, docs\x.html or src/renderer, file names like NOTES.md and single words like README or docs.
 * Only here accept paths with spaces in general. Nothing is drawn as a link until it is found.
 */
export function replyPathOfCode(code: string): string | null {
  const text = code.trim();
  if (!text || text.length > 4096 || /[\0\r\n]/.test(text)) return null;
  const path = text.replace(LINE_TAIL, '');
  if (SCHEME.test(path) && !/^file:\/\//i.test(path)) return null;
  if (NETWORK.test(path)) return null;
  if (/[<>|*?"]/.test(path) || path.includes('${') || path.startsWith('-')) return null;
  const rooted = ROOTED.test(path);
  if (!rooted && DOMAIN_HEAD.test(path)) return null;
  const separated = /[\\/]/.test(path);
  if (!rooted && !separated) {
    if (!(hasExtension(path) && (FILE_EXT.test(path) || BARE_EXT.test(path))) && !BARE_NAME.test(path)) return null;
  } else if (!hasExtension(path) && !folderShaped(path)) return null;
  if (/\s/.test(path)) {
    const parts = path.split(/\s+/);
    // Exclude command lines like git add src/a.ts or node a.js --flag.
    if (!rooted && separated && !/[\\/]/.test(parts[0])) return null;
    if (parts.slice(1).some(part => part.startsWith('-'))) return null;
  }
  return path;
}

/**
 * Return a local Markdown link path including file:// targets, otherwise null. Decode encoded targets
 * and strip fragments and queries. Exclude http(s), mailto and targets starting with # or two slashes.
 */
export function replyPathOfHref(href: string): string | null {
  let value = href.trim();
  try { value = decodeURI(value); } catch { /* Keep undecodable targets unchanged. */ }
  if (!value || value.length > 4096 || /[\0\r\n]/.test(value)) return null;
  if (value.startsWith('#') || value.startsWith('?') || value.startsWith('//')) return null;
  const cut = value.search(/[?#]/);
  // Strip trailing :line from links as in inline code and prose, before a.ts:12 can pass for a scheme.
  const path = (cut >= 0 ? value.slice(0, cut) : value).replace(LINE_TAIL, '');
  if (SCHEME.test(path) && !/^file:\/\//i.test(path)) return null;
  if (NETWORK.test(path)) return null;
  // Keep only visible text for schemeless domain links like [Docs](docs.python.org).
  if (!ROOTED.test(path) && DOMAIN_HEAD.test(path)) return null;
  return hasExtension(path) || folderShaped(path) ? path : null;
}

/** Is this link label itself a file path, so that only its file name needs showing? Words such as A/B stay whole. */
export function fileLabel(text: string): boolean {
  return replyPathOfCode(text) !== null && hasExtension(text.replace(LINE_TAIL, ''));
}

/**
 * Split literal path labels into directory prefix and filename or final directory name for trailing slashes.
 * Accept both / and \ as separators. Without either, dir is empty.
 */
export function splitPathLabel(text: string): { dir: string; name: string } {
  const match = /^([\s\S]*[\\/])?([^\\/]+[\\/]*)$/.exec(text);
  return match ? { dir: match[1] ?? '', name: match[2] } : { dir: '', name: text };
}

/**
 * Path link node. Callers wire clicks through markdown.ts document delegation or the question card.
 * For literal path labels (rawLabel), visually hide only the prefix to show the filename while preserving full selection, copying and screen reader text.
 */
export function replyPathLink(path: string, label: string, rawLabel = false): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'md-link md-path';
  link.href = '#';
  link.draggable = false;
  link.dataset.replyPath = path;
  link.title = path;
  const { dir, name } = rawLabel ? splitPathLabel(label) : { dir: '', name: label };
  if (dir) {
    const hidden = document.createElement('span');
    hidden.className = 'md-path-dir';
    hidden.textContent = dir;
    link.append(hidden, document.createTextNode(name));
  } else link.textContent = label;
  return link;
}

/** Append text to parent with absolute paths converted to links. Use text nodes only and never innerHTML. */
export function appendWithReplyPaths(parent: Node, text: string, link: (path: string, label: string, rawLabel?: boolean) => Node = replyPathLink): void {
  let at = 0;
  for (const span of findReplyPaths(text)) {
    if (span.start > at) parent.appendChild(document.createTextNode(text.slice(at, span.start)));
    parent.appendChild(link(span.path, text.slice(span.start, span.end), true));
    at = span.end;
    if (span.short) (parent.lastChild as HTMLElement).dataset.replyShort = span.short;
  }
  if (at < text.length) parent.appendChild(document.createTextNode(text.slice(at)));
}
