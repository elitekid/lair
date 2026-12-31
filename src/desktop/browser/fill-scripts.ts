export const KIND_SCRIPT = `function () {
  if (!this.isConnected) return { kind: 'gone' };
  const tag = this.tagName;
  const locked = Boolean(this.disabled || this.readOnly);
  if (tag === 'INPUT') {
    const type = (this.type || 'text').toLowerCase();
    return { kind: type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : type === 'file' ? 'file' : 'text', type, locked, multiple: Boolean(this.multiple), checked: Boolean(this.checked) };
  }
  if (tag === 'TEXTAREA') return { kind: 'text', type: 'textarea', locked };
  if (tag === 'SELECT') return { kind: 'select', multiple: Boolean(this.multiple), locked };
  if (this.isContentEditable) return { kind: 'editable', locked: false };
  return { kind: 'other' };
}`;
export const READ_SCRIPT = `function () {
  if (this.tagName === 'SELECT') return { selected: Array.from(this.selectedOptions).map(o => o.value) };
  if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) return { checked: this.checked };
  if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') return { value: this.value };
  return { value: this.textContent || '' };
}`;
export const SET_SCRIPT = `function (value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}`;
export const SELECT_SCRIPT = `function (wanted) {
  const options = Array.from(this.options);
  const picks = [];
  for (const item of wanted) {
    const option = options.find(o => !o.disabled && o.value === item) || options.find(o => !o.disabled && o.text.trim() === String(item).trim());
    if (!option) return { ok: false, why: 'missing' };
    picks.push(option);
  }
  if (!this.multiple && picks.length !== 1) return { ok: false, why: 'many' };
  for (const option of options) option.selected = picks.includes(option);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, selected: picks.map(o => o.value) };
}`;
