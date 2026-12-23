// Invoke the gate in dist/char/gate-entry.cjs with remote requests and record whether they reach the backend.
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const entry = createRequire(import.meta.url)(resolve(HERE, '..', '..', '..', 'dist', 'char', 'gate-entry.cjs'));

export const DEVICES = {
  'view-only': { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceName: '보기 전용 기기', permission: 'view-only' },
  full: { deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceName: '전체 권한 기기', permission: 'full' },
};

/**
 * @param backend The startBackend result. The gate's callBackend matches IDs through this port.
 * @returns { call(device, channel, args), reached } reached lists request kinds sent to the backend and resets on each call.
 */
export function createGateHarness({ backend, dataDirectory, events = false }) {
  let reached = [];
  let received = [];
  const callBackend = async (request, options) => {
    options?.remoteBeforePost?.();
    reached.push({ kind: request?.kind ?? null, remote: options?.remote === true });
    const answer = await backend.request(request, { remote: options?.remote === true, tempVisible: options?.tempVisible === true });
    if ('error' in answer) throw Object.assign(new Error(answer.error), { ...(answer.code ? { code: answer.code } : {}), ...(answer.i18n ? { i18n: answer.i18n } : {}) });
    return answer.value;
  };
  const sendAppEvent = events ? (channel, args, except) => { received.push({ channel, args: structuredClone(args), except: except ?? null }); } : undefined;
  const gate = entry.createCharGate({ dataDirectory, callBackend, sendAppEvent });
  let counter = 0;
  return {
    /** With options.value === true, include successful results in value. Event-enabled harnesses also include received events. */
    async call(deviceName, channel, args, options) {
      const device = DEVICES[deviceName];
      const ctx = { registryEpoch: 1, deviceId: device.deviceId, keyHash: `char-key-${deviceName}`, permission: device.permission };
      reached = [];
      received = [];
      let outcome;
      try {
        const value = await gate.remoteRequest({
          id: `char-gate-${++counter}`, ...device, deviceKind: 'desktop', channel, args, registryEpoch: 1,
          doorInstanceId: 'char-door', requestInstanceId: `char-instance-${counter}`, ctx,
        }, () => {});
        outcome = options?.value === true
          ? { ok: true, value: value === undefined ? null : value }
          : { ok: true, ...(value === null || value === undefined ? { value: null } : {}) };
      } catch (error) {
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error),
          ...(error?.code ? { code: error.code } : {}), ...(error?.i18n ? { i18n: error.i18n } : {}) };
      }
      return { ...outcome, reachedBackend: reached.length > 0, backend: reached, ...(events ? { events: received } : {}) };
    },
  };
}
