export interface LoginNative {
  /** Returns the trimmed name, an empty string for a bad shape, or NUL when the name is taken. */
  accountNameCheck(raw: string, taken: readonly string[]): string;
  loginUrl(engine: 'claude' | 'grok', output: string): string;
  loginTail(engine: 'claude' | 'grok' | 'codex' | 'stderr', output: string, code: string, mapped: boolean): string;
  loginCodeValid(engine: 'claude' | 'agy', code: string): boolean;
  claudeHomeValid(config: string, home: string, id: string): boolean;
  claudeStatus(text: string, out: Float64Array): string;
  loginScreen(input: string, tail: string, previous: string, settled: boolean, found: boolean, info: Float64Array): string[];
  codexFrame(line: string, requests: readonly string[], login: boolean, mapped: boolean): string[];
  codexModelRanges(path: string, window: number, limit: number, minimum: number): Promise<string[]>;
  codexLoginOutcome(state: 'probe', blocked: boolean, chatgpt: boolean, cancelled: boolean, expired: boolean, failed: boolean): 'blocked' | 'out' | 'verify';
  codexLoginOutcome(state: string, blocked: boolean, chatgpt: boolean, cancelled: boolean, expired: boolean, failed: boolean): string;
}

export const LOGIN_NATIVE: (keyof LoginNative)[] = [
  'accountNameCheck', 'loginUrl', 'loginTail', 'loginCodeValid', 'claudeHomeValid', 'claudeStatus',
  'loginScreen', 'codexFrame', 'codexModelRanges', 'codexLoginOutcome',
];

// Reserve one BMP unit per surrogate only when this range is unused by the source.
const lone = /[\ud800-\udfff]/u;
const reserved = /[\ue000-\ue7ff]/;
const encodeUnits = (s: string) => s.replace(/[\ud800-\udfff]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x800));
const decodeUnits = (s: string) => s.replace(/[\ue000-\ue7ff]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x800));

export function loginTail(api: LoginNative, engine: Parameters<LoginNative['loginTail']>[0], text: string, code = ''): string {
  if ((!lone.test(text) && !lone.test(code)) || reserved.test(text) || reserved.test(code)) return api.loginTail(engine, text, code, false);
  return decodeUnits(api.loginTail(engine, encodeUnits(text), encodeUnits(code), true));
}

export function codexFrame(api: LoginNative, line: string, requests: readonly string[], login: boolean): string[] {
  if ((!lone.test(line) && !/\\u[dD][89a-fA-F]/.test(line)) || reserved.test(line) || /\\u[eE][0-7]/.test(line)) {
    return api.codexFrame(line, requests, login, false);
  }
  // Skip literal backslash pairs. Leave JSON syntax and all other escapes to the reader.
  const mapped = encodeUnits(line).replace(/\\\\|\\u([dD][89a-fA-F][\da-fA-F]{2})/g,
    (raw, hex) => hex ? String.fromCharCode(parseInt(hex, 16) + 0x800) : raw);
  return api.codexFrame(mapped, requests, login, true).map(decodeUnits);
}

/** Decode only RPC fields passed through to existing JS consumers. */
export function rpcValues(fields: string[], start: number): unknown[] {
  // Fold the preorder stream backwards so deeply nested replies need no JS recursion.
  const stack: unknown[] = [];
  for (let pos = fields.length - 1; pos >= start; pos--) {
    const token = fields[pos];
    switch (token[0]) {
      case 'u': stack.push(undefined); break;
      case 's': stack.push(token.slice(1)); break;
      case 'n': stack.push(null); break;
      case 't': stack.push(true); break;
      case 'f': stack.push(false); break;
      case '[': stack.push(Array.from({ length: Number(token.slice(1)) }, () => stack.pop())); break;
      case '{': {
        const entries: [string, unknown][] = [];
        for (let i = Number(token.slice(1)); i > 0; i--) entries.push([stack.pop() as string, stack.pop()]);
        stack.push(Object.fromEntries(entries));
        break;
      }
      default: stack.push(Number(token));
    }
  }
  return stack.reverse();
}
