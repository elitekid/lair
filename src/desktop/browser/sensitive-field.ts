/** Apply the same test to CDP attributes and isolated-world elements. */
export function sensitiveField(tag: string, type: string, autocomplete: string): boolean {
  return tag.toUpperCase() === 'INPUT' && type.toLowerCase() === 'password'
    || autocomplete.toLowerCase().split(/\s+/).some(word =>
      word.startsWith('cc-') || word === 'current-password' || word === 'new-password' || word === 'one-time-code');
}

export const SECRET_NODE_SCRIPT = `function () {
  return { secret: (${sensitiveField})(this.tagName || '', this.getAttribute?.('type') || '', this.getAttribute?.('autocomplete') || '') };
}`;
