// Google sign-in hosts see a User-Agent that names Lair; everything else stays Chrome-style, in request headers and in pages.
// Runs real Electron against a local server that answers for every host, so nothing leaves this machine.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';

const directory = mkdtempSync(join(tmpdir(), 'lair-login-ua-'));
const openssl = process.platform === 'win32' ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe'), 'openssl'].find(path => path === 'openssl' || existsSync(path)) : 'openssl';
/** Request headers by address. */
const requests = new Map();
let stops;
const servers = [];

function answer(scheme) {
  return (request, response) => {
    const address = `${scheme}://${request.headers.host}${request.url}`;
    requests.set(address, request.headers);
    const url = new URL(address);
    if (url.pathname === '/sub' && url.searchParams.get('of')?.includes('/hang')) return;
    if (url.searchParams.has('empty')) { response.writeHead(204).end(); return; }
    const to = url.searchParams.get('to');
    if (to) { response.writeHead(302, { location: to }).end(); return; }
    const frame = url.searchParams.get('frame');
    // A network answers after a moment, which a page covered by the debugger during a redirect relies on.
    setTimeout(() => response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(url.pathname === '/sub' ? '' : `<!doctype html><body><script>window.atLoad = navigator.userAgent</script><img src="/sub?of=${encodeURIComponent(address)}">${frame ? `<iframe src="${frame}"></iframe>` : ''}`), 100);
  };
}
const listen = server => new Promise(done => { servers.push(server); server.listen(0, '127.0.0.1', () => done(server.address().port)); });

before(async () => {
  const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
  const made = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=test'], { encoding: 'utf8' });
  assert.equal(made.status, 0, `openssl: ${made.error?.message ?? made.stderr}`);
  const https = await listen(createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, answer('https')));
  const http = await listen(createHttp(answer('http')));
  // The bundle loads the browser module from beside itself, as the built app does.
  const script = join(directory, 'desktop', 'app.cjs');
  const native = `documents/native/browser-${process.platform}-${process.arch}.node`;
  cpSync(join('dist', native), join(directory, native));
  await build({ entryPoints: ['test/characterization/harness/login-user-agent-app.mjs'], outfile: script, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'warning' });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const linux = process.platform === 'linux' ? ['--no-sandbox', ...(env.DISPLAY || env.WAYLAND_DISPLAY ? [] : ['--ozone-platform=headless', '--disable-gpu'])] : [];
  const child = spawn(process.execPath, ['node_modules/electron/cli.js', script, `--host-resolver-rules=MAP *:443 127.0.0.1:${https}, MAP *:80 127.0.0.1:${http}`,
    '--ignore-certificate-errors', '--no-proxy-server', '--use-mock-keychain', '--password-store=basic', ...linux, join(directory, 'data')], { env });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 150_000);
  await new Promise(done => child.on('close', done));
  clearTimeout(timer);
  const line = output.split(/\r?\n/).find(text => text.startsWith('STOPS '));
  assert.ok(line, `Electron run gave no result:\n${output.slice(-3000)}`);
  stops = JSON.parse(line.slice(6));
}, { timeout: 200_000 });

after(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

const NAMED = / Lair\/\S+ Chrome\//;
const header = address => { const headers = requests.get(address); assert.ok(headers, `no request for ${address}`); return headers['user-agent']; };
const sub = address => `${new URL(address).origin}/sub?of=${encodeURIComponent(address)}`;
// A page reached through a server redirect is covered by the debugger as it commits, so only its value after loading is fixed.
const settled = ({ atLoad, ...rest }) => rest;
/** The page reads it, and its request and subresource carried the same value. */
function assertNamed(stop, address, redirected = false) {
  assert.match(stops[stop].ua ?? '', NAMED, `${stop}: ${JSON.stringify(stops[stop])}`);
  if (!redirected) assert.equal(stops[stop].atLoad, stops[stop].ua, `${stop} while loading`);
  assert.equal(header(address), stops[stop].ua, `${stop} request`);
  assert.equal(header(sub(address)), stops[stop].ua, `${stop} subresource`);
}
/** Exactly as before any sign-in visit: page values and the headers that identify the browser. */
function assertUntouched(stop, address, redirected = false) {
  const read = redirected ? settled : value => value;
  assert.deepEqual(read(stops[stop]), read(stops.first), `${stop} page values`);
  if (!address) return;
  assert.equal(header(address), stops.first.ua, `${stop} request`);
  assert.equal(header(sub(address)), stops.first.ua, `${stop} subresource`);
}

test('a page that never visited sign-in keeps the Chrome-style value and client hints', () => {
  assert.doesNotMatch(stops.first.ua, /Lair|Electron/);
  assert.equal(stops.first.atLoad, stops.first.ua);
  assert.ok(stops.first.data.brands.length > 0);
  assertUntouched('first', 'https://start.test/first');
});

test('a link into a sign-in host names Lair and leaving restores the earlier value from the first request', () => {
  assertNamed('link', 'https://accounts.google.com/link');
  assert.deepEqual(stops.link.data, stops.first.data);
  assertUntouched('fromLink', 'https://start.test/from-link');
  const [before, after] = ['https://start.test/first', 'https://start.test/from-link'].map(address => {
    const { referer, 'sec-fetch-site': site, 'sec-fetch-user': user, ...rest } = requests.get(address);
    return rest;
  });
  assert.deepEqual(after, before);
});

test('a server redirect into a sign-in host loads and names Lair', () => {
  assert.equal(header('https://mail.google.com/m?to=https://accounts.google.com/redirected'), stops.first.ua);
  assertNamed('redirected', 'https://accounts.google.com/redirected', true);
  assert.deepEqual(stops.redirected.data, stops.first.data);
});

test('a server redirect out of a sign-in host restores the value, and the next visit names Lair again', () => {
  assertUntouched('back', 'https://mail.google.com/back', true);
  assertNamed('again', 'https://accounts.youtube.com/again');
});

test('leaving for plain http, going back and leaving a page still loading all follow the address', () => {
  assert.equal(header('http://start.test/plain-http'), stops.first.ua);
  assert.deepEqual([stops.plainHttp.ua, stops.plainHttp.atLoad], [stops.first.ua, stops.first.ua]);
  assert.match(stops.history.ua ?? '', NAMED, JSON.stringify(stops.history));
  assertUntouched('fromLoading', 'https://start.test/from-loading');
});

test('a navigation that is refused or brings nothing leaves the page with the value of its own address', () => {
  assert.match(stops.stay.ua ?? '', NAMED);
  for (const index of [0, 1, 2]) {
    assertUntouched(`stayedPlain${index}`);
    assert.deepEqual(stops[`stayedNamed${index}`], stops.stay, `stayedNamed${index}`);
  }
});

test('a sign-in frame inside another page keeps that page value', () => {
  assert.equal(stops.framed.ua, stops.first.ua);
  assert.equal(header('https://accounts.google.com/framed'), stops.first.ua);
  assert.equal(header(sub('https://accounts.google.com/framed')), stops.first.ua);
});

test('a popup names Lair on sign-in only, and its opener is left alone', () => {
  for (const [name, address] of [['popup', 'https://accounts.google.com/popup'], ['popupRedirected', 'https://accounts.google.com/popup-redirected']]) {
    assertNamed(name, address, name === 'popupRedirected');
    assert.deepEqual(stops[name].data, stops.first.data);
    assertUntouched(`${name}Opener`);
    assertUntouched(`${name}Left`, `https://start.test/${name}-left`);
  }
});
