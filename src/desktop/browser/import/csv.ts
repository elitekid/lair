// Parse password CSV using RFC 4180 rules. Never log values.
import type { ImportLogin } from './protocol';

/** Support quoted newlines and doubled quote escapes. Skip blank lines. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const endRow = (): void => {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { if (text[i + 1] === '\n') i++; endRow(); }
    else if (c === '\n') endRow();
    else field += c;
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

const URL_NAMES = ['url', 'website', 'login_uri', 'hostname', 'web site'];
const USER_NAMES = ['username', 'user name', 'login', 'login_username'];
const PASSWORD_NAMES = ['password', 'login_password'];
const OTP_NAMES = ['otpauth', 'otpauth url'];

/** Map columns by header. Return null if URL or password columns are missing and retain rows with empty passwords. */
export function mapPasswordRows(rows: string[][]): { items: ImportLogin[] } | null {
  if (rows.length === 0) return null;
  const header = rows[0].map(h => h.trim().toLowerCase());
  const find = (names: string[]): number => header.findIndex(h => names.includes(h));
  const url = find(URL_NAMES);
  const password = find(PASSWORD_NAMES);
  if (url < 0 || password < 0) return null;
  const user = find(USER_NAMES);
  const otp = find(OTP_NAMES);
  const items: ImportLogin[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const item: ImportLogin = { url: (r[url] ?? '').trim(), username: user >= 0 ? r[user] ?? '' : '', password: r[password] ?? '' };
    const code = otp >= 0 ? (r[otp] ?? '').trim() : '';
    if (code) item.otpauth = code;
    items.push(item);
  }
  return { items };
}
