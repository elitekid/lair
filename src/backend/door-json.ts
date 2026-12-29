import type { DoorPort } from './runtime';

/** Only the backend end of each door remembers which replies should travel as text. */
export function withJsonReplies(port: DoorPort): DoorPort {
  const pending = new Set<string>();
  port.onClose(() => pending.clear());
  return {
    ...port,
    onMessage: callback => port.onMessage(data => {
      const request = data as { id?: unknown; json?: unknown } | null;
      if (typeof request?.id === 'string' && request.json === true) pending.add(request.id);
      callback(data);
    }),
    postMessage(message) {
      const reply = message as { id?: unknown; value?: unknown; error?: unknown } | null;
      if (typeof reply?.id === 'string' && pending.delete(reply.id) && 'value' in reply && !('error' in reply)) {
        let json: string | undefined;
        try { json = JSON.stringify(reply.value); } catch { /* Fall back to the original structured message. */ }
        if (json !== undefined) return port.postMessage({ id: reply.id, json });
      }
      port.postMessage(message);
    },
    close() { pending.clear(); port.close(); },
  };
}
