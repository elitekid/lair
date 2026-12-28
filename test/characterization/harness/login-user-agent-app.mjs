// Electron main process for login-user-agent.test.mjs. Drives preview pages (the app's newView and session runtime) through the
// ways into and out of a sign-in host and prints what navigator says at each stop. The test process serves every host and records headers.
import { app, BaseWindow, session } from 'electron';
import { newView } from '../../../src/desktop/browser/new-view';
import { createSessionRuntime } from '../../../src/desktop/browser/session-runtime';

app.setPath('userData', process.argv.at(-1));
const PARTITION = 'persist:login-ua';
// atLoad is what the page's own script saw while it was still loading.
const READ = `(async () => ({ ua: navigator.userAgent, atLoad: window.atLoad, languages: navigator.languages,
  data: navigator.userAgentData && await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'platformVersion', 'fullVersionList', 'uaFullVersion', 'model', 'wow64']) }))()`;
const stops = {};

const sleep = ms => new Promise(done => setTimeout(done, ms));
/** Wait for the page at url to be ready. A dropped navigation is reported instead of waiting forever. */
async function arrive(contents, url) {
  for (let waited = 0; waited < 8000; waited += 50) {
    if (contents.getURL() === url && await contents.mainFrame.executeJavaScript('location.href + " " + document.readyState').then(seen => seen.startsWith(`${url} `) && !seen.endsWith(' loading'), () => false)) return true;
    await sleep(50);
  }
  return false;
}
async function stop(name, contents, url) {
  const arrived = await arrive(contents, url);
  // Let subresources and records sent while leaving reach the server.
  await sleep(300);
  stops[name] = arrived ? await contents.executeJavaScript(READ) : { stuck: contents.getURL() };
}
/** Leave the way a page does: a link click or a script. mainFrame does not wait for a page that is still loading. */
const go = (contents, url) => contents.mainFrame.executeJavaScript(`setTimeout(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(url)}; document.body.append(a); a.click(); })`, true);

function attach(contents) {
  contents.debugger.attach('1.3');
  return contents.debugger.sendCommand('Page.enable');
}

app.whenReady().then(async () => {
  const runtime = createSessionRuntime();
  await runtime.acquire(PARTITION, { owns: () => false, request: () => undefined, check: () => false, file: () => undefined, download: () => undefined });
  const window = new BaseWindow({ show: false, width: 800, height: 600 });
  const open = async () => {
    const view = newView(PARTITION);
    window.contentView.addChildView(view);
    await view.webContents.loadURL('about:blank');
    await attach(view.webContents);
    // Refuse addresses as the preview browser's navigation guard does.
    const refuse = event => { if (event.url.includes('blocked')) event.preventDefault(); };
    view.webContents.on('will-navigate', refuse);
    view.webContents.on('will-redirect', refuse);
    return view.webContents;
  };
  const tab = await open();
  const load = url => { tab.loadURL(url).catch(() => undefined); };

  load('https://start.test/first'); await stop('first', tab, 'https://start.test/first');

  await go(tab, 'https://accounts.google.com/link'); await stop('link', tab, 'https://accounts.google.com/link');
  await go(tab, 'https://start.test/from-link'); await stop('fromLink', tab, 'https://start.test/from-link');

  load('https://mail.google.com/m?to=https://accounts.google.com/redirected'); await stop('redirected', tab, 'https://accounts.google.com/redirected');
  await go(tab, 'https://accounts.google.com/leave?to=https://mail.google.com/back'); await stop('back', tab, 'https://mail.google.com/back');
  await go(tab, 'https://accounts.youtube.com/again'); await stop('again', tab, 'https://accounts.youtube.com/again');
  load('http://start.test/plain-http'); await stop('plainHttp', tab, 'http://start.test/plain-http');

  tab.navigationHistory.goBack(); await stop('history', tab, 'https://accounts.youtube.com/again');

  load('https://accounts.google.com/hang?loading'); await arrive(tab, 'https://accounts.google.com/hang?loading');
  await go(tab, 'https://start.test/from-loading'); await stop('fromLoading', tab, 'https://start.test/from-loading');

  // Navigations that end without leaving the page: refused, refused at a redirect, or answered with nothing.
  const stay = async (name, url) => {
    await go(tab, url);
    await sleep(600);
    stops[name] = await tab.executeJavaScript(READ);
  };
  const ENDINGS = host => [`https://${host}/blocked`, `https://${host}/nothing?empty`, `https://mail.google.com/m?to=https://${host}/blocked-redirect`];
  for (const [index, url] of ENDINGS('accounts.google.com').entries()) await stay(`stayedPlain${index}`, url);
  load('https://accounts.google.com/stay'); await stop('stay', tab, 'https://accounts.google.com/stay');
  for (const [index, url] of [`https://start.test/blocked`, `https://start.test/nothing?empty`, `https://accounts.google.com/x?to=https://start.test/blocked-redirect`].entries()) await stay(`stayedNamed${index}`, url);

  load('https://start.test/framing?frame=https://accounts.google.com/framed'); await stop('framing', tab, 'https://start.test/framing?frame=https://accounts.google.com/framed');
  const framed = tab.mainFrame.frames.find(frame => frame.url === 'https://accounts.google.com/framed');
  stops.framed = framed ? await framed.executeJavaScript(READ) : { stuck: 'no frame' };

  // window.open, taken over into a tab view as popup.ts does.
  for (const [name, url, lands] of [['popup', 'https://accounts.google.com/popup', 'https://accounts.google.com/popup'],
    ['popupRedirected', 'https://mail.google.com/p?to=https://accounts.google.com/popup-redirected', 'https://accounts.google.com/popup-redirected']]) {
    let popup;
    tab.setWindowOpenHandler(() => ({ action: 'allow', createWindow: options => {
      const view = newView(PARTITION, options.webContents);
      window.contentView.addChildView(view);
      popup = view.webContents;
      void attach(popup);
      return popup;
    } }));
    await tab.executeJavaScript(`void window.open(${JSON.stringify(url)})`, true);
    for (let waited = 0; !popup && waited < 5000; waited += 50) await sleep(50);
    await stop(name, popup, lands);
    stops[`${name}Opener`] = await tab.executeJavaScript(READ);
    await go(popup, `https://start.test/${name}-left`); await stop(`${name}Left`, popup, `https://start.test/${name}-left`);
    popup.close();
  }

  console.log(`STOPS ${JSON.stringify(stops)}`);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
