import { connect } from 'node:net';

/** Timeout in ms for one local port check. */
const PROBE_MS = 300;

/** Briefly connect to a local port to check whether it is open. */
export function probePort(port: number): Promise<boolean> {
  return new Promise(done => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (ok: boolean) => { socket.destroy(); done(ok); };
    socket.setTimeout(PROBE_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
