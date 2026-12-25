// Normalize recordings for comparison.
// - Assign UUIDs <id-1>, <id-2> and so on in discovery order, reusing aliases across responses and rows even inside strings.
// - Replace integer and ISO timestamps under keys ending in At, _at or Time with <t>. Collect originals for range and ordering checks. Treat integers as milliseconds.
// - Preserve array order.
import { win32 } from 'node:path';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME_KEY = /(At|_at|Time)$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// Normalize JSON embedded in error messages such as LAIR_NOTE_CONFLICT:{...} recursively.
const CODED_JSON = /^([A-Z][A-Z_]+):([\[{][\s\S]*)$/;

export function createNormalizer() {
  const aliases = new Map();
  /** { path, key, value, range, carried } retains original timestamps. range holds { before, after } for the originating request or dump. */
  const times = [];
  /** Track id, field and value separated by NUL across normalize calls. Repeated values for the same item and field are carried timestamps. */
  const seen = new Set();
  /** Entries where creation follows modification. */
  const orderViolations = [];

  const alias = (id) => {
    const key = id.toLowerCase();
    if (!aliases.has(key)) aliases.set(key, `<id-${aliases.size + 1}>`);
    return aliases.get(key);
  };
  /** Map run-specific literals such as actual paths to placeholders. Register longer paths first (directory before root). */
  const literals = [];
  /** Pattern for Windows path suffixes after placeholders, populated by addLiteral. */
  const windowsAfter = [];
  const text = (value) => {
    let out = value;
    for (const [from, to] of literals) out = out.split(from).join(to);
    for (const after of windowsAfter) out = out.replace(after, (_, label, rest) => label + rest.replace(/\\+/g, '/'));
    return out.replace(UUID, alias);
  };
  const epochOf = (value) => (typeof value === 'number' ? value : Date.parse(value));

  const normalize = (root, label = '', range = null) => {
    const found = [];
    const note = (path, key, value, ownerId) => {
      const token = typeof ownerId === 'string' ? `${ownerId}\u0000${key}\u0000${value}` : null;
      times.push({ path, key, value, range, carried: token !== null && seen.has(token) });
      if (token !== null) found.push(token);
    };
    const walk = (value, path, key, ownerId) => {
      if (typeof value === 'number' && Number.isInteger(value) && key && TIME_KEY.test(key)) {
        note(path, key, value, ownerId);
        return '<t>';
      }
      if (typeof value === 'string') {
        if (key && TIME_KEY.test(key) && ISO.test(value)) { note(path, key, value, ownerId); return '<t>'; }
        const coded = CODED_JSON.exec(value);
        if (coded) {
          try { return `${coded[1]}:${JSON.stringify(walk(JSON.parse(coded[2]), `${path}#json`, undefined, undefined))}`; } catch { /* Treat invalid JSON as plain text. */ }
        }
        // Workspace-relative paths use backslashes on Windows, and recordings use forward slashes. This hides a product
        // difference: the file panel compares these paths with slash paths, so do not read it as both being accepted.
        if (key === 'relative' && process.platform === 'win32') return text(value).replace(/\\/g, '/');
        return text(value);
      }
      if (Array.isArray(value)) return value.map((item, index) => walk(item, `${path}[${index}]`, undefined, undefined));
      if (value && typeof value === 'object') {
        const out = {};
        const id = typeof value.id === 'string' ? value.id : undefined;
        for (const [name, item] of Object.entries(value)) out[text(name)] = walk(item, `${path}.${name}`, name, id);
        const created = value.createdAt ?? value.created_at;
        const updated = value.updatedAt ?? value.updated_at;
        if (created !== undefined && updated !== undefined && epochOf(created) > epochOf(updated)) orderViolations.push({ path, created, updated });
        return out;
      }
      return value;
    };
    const result = walk(root === undefined ? null : root, label, undefined, undefined);
    for (const token of found) seen.add(token);
    return result;
  };

  return {
    /** When supplied, range bounds timestamps from this value within { before, after }. */
    normalize,
    times,
    orderViolations,
    /** Apply the same aliases to test-generated strings such as IDs included in requests. */
    text,
    /** Replace occurrences of from with to when recording strings such as temporary paths. Ignore empty strings. */
    // After replacing absolute Windows paths containing backslashes, convert runs of backslashes in the immediate suffix to single forward slashes.
    // This matches macOS and Linux baselines. Stop at invalid Windows filename characters (" * : < > ? | or control characters).
    // Preserve backslashes in macOS and Linux filenames.
    addLiteral: (from, to) => {
      if (!from) return;
      literals.push([from, to]);
      if (from.includes('\\') && win32.isAbsolute(from)) {
        windowsAfter.push(new RegExp(`(${to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})([^"*:<>?|\\u0000-\\u001f]*)`, 'g'));
      }
    },
  };
}

/**
 * Check all timestamp fields against their ranges, interpreting integers as milliseconds and strings as ISO timestamps.
 * Use the originating request or dump range or fallback if absent. Skip only carried values previously seen for the same id and field.
 */
export function timesOutsideRange(times, fallbackBefore, fallbackAfter) {
  const bad = [];
  for (const entry of times) {
    if (entry.carried) continue;
    const before = entry.range?.before ?? fallbackBefore;
    const after = entry.range?.after ?? fallbackAfter;
    const at = typeof entry.value === 'number' ? entry.value : Date.parse(entry.value);
    if (!(at >= before && at <= after)) bad.push({ path: entry.path, key: entry.key, value: entry.value, before, after });
  }
  return bad;
}
