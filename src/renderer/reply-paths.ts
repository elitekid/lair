// Shared pure functions and link helpers detect local file paths in Markdown replies and question cards.
// Pass matches unchanged to the backend, which independently verifies their presence in the request text.

export interface PathSpan { start: number; end: number; path: string }

/** Repeatedly strip trailing punctuation from paths. */
const TAIL_PUNCT = /[.,;:!?)\]}」』"'>]+$/;
/** Non-ASCII suffixes like Korean particles following ASCII extensions belong to surrounding prose. */
const NON_ASCII_TAIL = /[^\x00-\x7f]+$/;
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

function trimTail(value: string): string {
  let text = value;
  for (;;) {
    const next = text.replace(NON_ASCII_TAIL, '').replace(TAIL_PUNCT, '').replace(LINE_TAIL, '');
    if (next === text) return text;
    text = next;
  }
}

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

function trimFolder(value: string): string {
  let text = value;
  for (;;) {
    const next = text.replace(FOLDER_PROSE_TAIL, '').replace(TAIL_PUNCT, '').replace(LINE_TAIL, '');
    if (next === text) return text;
    text = next;
  }
}

/** Absolute paths in prose include /a/b.ext on macOS and Linux, C:\a\b.ext or C:/a/b.ext on Windows and ~/a/b.ext. Only SPACED matches spaced folders. */
export function findReplyPaths(text: string): PathSpan[] {
  const spans: PathSpan[] = [];
  if (!text || text.length > 200_000) return spans;
  let covered = 0;
  for (const match of text.matchAll(ABSOLUTE)) {
    const start = match.index ?? 0;
    if (start < covered) continue;
    let path = trimTail(match[0]);
    // If followed by a single space, check for a longer path through a spaced folder.
    if (text[start + match[0].length] === ' ') {
      const sample = text.slice(start, start + 4096);
      const eol = sample.search(/[\r\n]/);
      const line = eol < 0 ? sample : sample.slice(0, eol);
      const next = match[0].length + 1;
      const spaced = line.includes('/', next) || line.includes('\\', next) ? SPACED.exec(line) : null;
      const longer = spaced ? trimTail(spaced[0]) : '';
      if (longer.length > path.length && /\s/.test(longer) && hasExtension(longer)
        && !longer.split(/[\\/]/).slice(0, -1).some(part => part.includes(' ') && part.split(' ').some(word => FILE_EXT.test(word.replace(LINE_TAIL, ''))))) path = longer;
    }
    if (!hasExtension(path) && !/\s/.test(path)) path = trimFolder(match[0]);
    if (path.length < 3 || NETWORK.test(path) || !(hasExtension(path) || folderShaped(path))) continue;
    // Require another directory because single components after a leading slash like /2.5 or /s.t often represent prose.
    if (path.startsWith('/') && !path.slice(1).includes('/')) continue;
    covered = start + path.length;
    spans.push({ start, end: covered, path });
  }
  return spans;
}

/**
 * If the entire inline code span is a path, return its link path without trailing :line. Otherwise return null.
 * Allow relative paths like src/a.ts, docs\x.html or src/renderer and file names like NOTES.md. Only here accept paths with spaces in general.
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
  if (!rooted && !/[\\/]/.test(path)) {
    if (/\s/.test(path) || !hasExtension(path) || !(FILE_EXT.test(path) || BARE_EXT.test(path))) return null;
  } else if (!hasExtension(path) && !folderShaped(path)) return null;
  if (/\s/.test(path)) {
    const parts = path.split(/\s+/);
    // Exclude command lines like git add src/a.ts or node a.js --flag.
    if (!rooted && !/[\\/]/.test(parts[0])) return null;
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
  if (SCHEME.test(value) && !/^file:\/\//i.test(value)) return null;
  const cut = value.search(/[?#]/);
  // Strip trailing :line from links as in inline code and prose.
  const path = (cut >= 0 ? value.slice(0, cut) : value).replace(LINE_TAIL, '');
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
  }
  if (at < text.length) parent.appendChild(document.createTextNode(text.slice(at)));
}
