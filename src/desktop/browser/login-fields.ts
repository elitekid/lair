/**
 * Shared in-page username selection expression for built-in autofill.ts and Chrome chrome/login.ts.
 * Arguments are pool in document order, pw for the password field or null and usable to check visibility and usability.
 * With pw, restrict candidates to its form or to unowned fields when pw has no form.
 * Prefer autocomplete username, then email, even after the password in password-first forms. Otherwise use a sole candidate regardless of order.
 * With multiple candidates, use the last text field before pw or the last text field if pw is absent.
 * Accept text, email and tel inputs or autocomplete username or email. Exclude one-time-code. Keep Korean out of the expression for the build literal check.
 */
/** Username input types shared by pre-write checks in autofill.ts and chrome/login.ts. */
export const LOGIN_USER_TYPES: readonly string[] = ['text', 'email', 'tel', 'search', 'url', 'number'];

export const PICK_LOGIN_USER = String.raw`((pool, pw, usable) => {
    const words = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    const textual = (el) => el instanceof HTMLInputElement && el !== pw && usable(el) && !words(el).includes('one-time-code')
      && (['text', 'email', 'tel'].includes((el.type || 'text').toLowerCase()) || words(el).includes('username') || words(el).includes('email'));
    const fields = Array.from(pool).filter((el) => textual(el) && (!pw || el.form === pw.form));
    const tagged = fields.find((el) => words(el).includes('username')) || fields.find((el) => words(el).includes('email'));
    if (tagged) return tagged;
    if (fields.length === 1) return fields[0];
    const before = pw ? fields.filter((el) => el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) : fields;
    return before[before.length - 1] || null;
  })`;
