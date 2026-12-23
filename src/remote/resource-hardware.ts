import type { SystemResourcesRequest, SystemResourcesReply } from '../shared/requests/system-resources';

const delivered = new WeakMap<object, string>();
type ResourceRead = Extract<SystemResourcesRequest, { kind: 'system-resources' }>;

/** Send hardware inventory first on new connections. Reuse only inventory received during the current connection. */
export async function readPeerResources(
  socket: object,
  request: ResourceRead,
  send: (request: ResourceRead) => Promise<unknown>,
): Promise<unknown> {
  const known = request.hardwareTag;
  if (typeof known !== 'string') return send(request);
  const value = await send(known === delivered.get(socket) ? request : { ...request, hardwareTag: '' });
  const reply = value as SystemResourcesReply | null;
  if (typeof reply?.hardwareTag === 'string' && 'memoryTotal' in reply) delivered.set(socket, reply.hardwareTag);
  return value;
}
