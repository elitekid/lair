import { createContext, runInContext, Script } from 'node:vm';
import { RAN, short, type Clock, type Halt } from './time';

const plain = /^(:|(?!(?:async|await|break|case|class|const|continue|delete|do|else|export|for|function|if|import|let|new|of|return|static|switch|throw|try|typeof|var|void|while|with|yield)\b)\p{L}[\p{L}\p{N}'’]*(?:[.!]$|,? +(?!(?:in|instanceof)\b)\p{L}))/u;
const continuation = ['else', 'catch', 'finally', 'while', '.', '?', ':', '&&', '||', '+', ')', ']', '}'];
const spoken = /^\s*say\(\s*("([^"\\]|\\.)*"|'([^'\\]|\\.)*'|`[^`$]*`)\s*\);?\s*$/;

type Call = (name: string, args: unknown[]) => unknown;

export class Stream {
  private context = createContext(Object.create(null), { microtaskMode: 'afterEvaluate' });
  private clock: Clock;
  private log: string[];
  private pending = '';
  private rest = '';
  private idle = 0;
  private ended: number;
  dead = false;
  /** The program ended with an error, or its done() was not taken. */
  failed = false;
  /** Why the program was cut. It stops the rest also when the program caught the error. */
  halt?: Halt;
  streak = 0;

  constructor(clock: Clock, log: string[], names: string[], call: Call) {
    this.clock = clock;
    this.log = log;
    this.ended = clock.now();
    // Only primitives cross the boundary. Functions, return objects and thrown
    // errors exposed to the script all have the context's own prototypes.
    const install = runInContext(`
      (host, names) => {
        const { parse, stringify } = JSON;
        const Failure = Error;
        for (const name of parse(names)) {
          globalThis[name] = (...args) => {
            const result = parse(host(name, stringify(args, (key, value) => key === 'to' && value === undefined ? null : value)));
            if (result.error !== undefined) throw new Failure(result.error);
            return result.value;
          };
        }
      }
    `, this.context);
    install((name: string, data: string) => {
      try {
        return JSON.stringify({ value: call(name, JSON.parse(data)) });
      } catch (error) {
        return JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      }
    }, JSON.stringify(names));
  }

  now() {
    return this.clock.now() - this.idle;
  }

  start() {
    this.dead = false;
    this.failed = false;
    this.halt = undefined;
    this.streak = 0;
    this.pending = '';
    this.rest = '';
  }

  feed(text: string, end = false) {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop()!;
    if (end && this.rest) lines.push(this.rest);
    for (const line of lines) {
      if (this.dead) return;
      this.line(line.replace(/\r$/, ''));
    }
    if (end && this.pending.trim()) this.run();
  }

  /** Run a complete program as one script: a syntax error runs nothing and no line is dropped. Returns the error. */
  program(source: string): string | undefined {
    try {
      new Script(source, { filename: 'program' }).runInContext(this.context);
    } catch (error) {
      const line = /\bprogram:(\d+)/.exec(String((error as Error | undefined)?.stack))?.[1];
      return `ERROR ${String(error)}${line ? ` in line ${line}` : ''}`;
    }
  }

  private line(source: string) {
    if (!this.pending && source.startsWith('see();')) source = 'see();';
    const t = source.trim();
    if (!t || t.startsWith('```')) return;
    if (!this.pending && !t.endsWith(';') && !t.includes(');') && plain.test(t)) return;
    if (this.pending && !continuation.some(s => t.startsWith(s))) this.run(true);
    this.pending += source + '\n';
    if (t.endsWith(';') && !this.pending.startsWith('do')) this.run(true);
  }

  private run(completeOnly = false) {
    if (this.dead) return;
    const source = this.pending;
    let script: Script;
    try {
      script = new Script(source);
    } catch (error) {
      if (completeOnly) return;
      Atomics.add(this.clock.flags, RAN, 1);
      this.fail(error);
      return;
    }
    this.pending = '';
    Atomics.add(this.clock.flags, RAN, 1);
    this.idle += this.clock.now() - this.ended;
    try {
      this.clock.check();
      // Separate scripts in the same context share the global lexical record,
      // including let/const bindings which are not properties of globalThis.
      script.runInContext(this.context);
      if (!this.dead && spoken.test(source) && ++this.streak >= 8) this.dead = true;
    } catch (error) {
      if (!this.dead) this.fail(error);
    } finally {
      this.ended = this.clock.now();
      if (this.halt && !this.dead) this.fail(this.halt);
    }
  }

  // Which statement, not its text: a program can carry what is typed into a password field.
  private fail(error: unknown) {
    this.dead = this.failed = true;
    this.log.push(`ERROR ${String(error)} in statement ${Atomics.load(this.clock.flags, RAN)}`);
  }
}
