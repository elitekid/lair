/** Poll every 100 ms until the condition holds. Return true if it holds within the limit. */
export async function waitUntil(done: () => boolean, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() >= until) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  return true;
}
