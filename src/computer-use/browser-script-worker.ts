import { parentPort, workerData } from 'node:worker_threads';
import { connect } from './channel';
import { Stream } from './stream';
import { Clock, RESPONSE, UNSURE } from './time';

const port = parentPort!;
const { code, names, outputBytes } = workerData as { code: string; names: string[]; outputBytes: number };
const flags = new Int32Array(new SharedArrayBuffer((UNSURE + 1) * Int32Array.BYTES_PER_ELEMENT));
const host = connect({ port, flags });
port.postMessage({ flags, response: RESPONSE });

// The parent times only execution between calls. Do not start the computer tool's wall-clock deadline.
const clock = new Clock(flags, () => {}, performance.now());
const stream = new Stream(clock, [], names, (name, args) => {
  if (name === 'say') {
    const value = typeof args[0] === 'string' ? args[0] : JSON.stringify(args[0]) ?? 'undefined';
    return host.say(value.slice(0, outputBytes + 1));
  }
  return host[name](...args);
});
// An async function in the program fails through a rejected promise, which must not read as success.
let rejected: string | undefined;
process.on('unhandledRejection', error => { rejected ??= `ERROR ${String(error)}`; });
const error = stream.program(code);
setImmediate(() => port.postMessage({ finished: true, error: error ?? rejected }));
