// The test window of the computer use contract test. It records what really happened in it.
// The runner talks to it through files in --data-dir: state.json (written on every change),
// command.json (from the runner) and reply.json.
// With --cover it is the other program: one window that lies over the test window and must receive no input.
const { app, BrowserWindow, ClipboardItem, clipboard, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const option = name => {
  const found = process.argv.find(value => value.startsWith(`--${name}=`));
  return found === undefined ? '' : found.slice(name.length + 3);
};
const dataDir = option('data-dir');
const title = option('title') || 'Lair Contract';
const sentinel = option('sentinel');
const parent = Number(option('parent')) || 0;
const covering = process.argv.includes('--cover');
if (!dataDir || (!sentinel && !covering)) {
  console.error('--data-dir and --sentinel are required');
  app.exit(2);
}
app.setPath('userData', path.join(dataDir, 'user-data'));
// Keep animations and timers running while other windows cover this one.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// An accessory app does not take the front at launch.
if (process.platform === 'darwin') app.setActivationPolicy('accessory');

const file = name => path.join(dataDir, name);
const state = { seq: 0, page: null, received: {} };
let main = null;
let cover = null;
let load = 0;
let arrived = () => undefined;
/** What the user had on the clipboard, put back at the end. null: it could not be read, so it is left alone. */
let saved = null;

function write(name, value) {
  const text = JSON.stringify(value);
  fs.writeFileSync(file(`${name}.tmp`), text);
  try { fs.renameSync(file(`${name}.tmp`), file(name)); }
  catch { fs.writeFileSync(file(name), text); }
}
const changed = () => { state.seq += 1; write('state.json', state); };

function makeWindow(extra) {
  const window = new BrowserWindow({
    x: 40, y: 40, width: 1180, height: 800, useContentSize: true, show: false, ...extra,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs') },
  });
  window.on('page-title-updated', event => event.preventDefault());
  return window;
}

ipcMain.on('contract:report', (event, report) => {
  if (main && event.sender === main.webContents) {
    if (report.load !== load) return;
    state.page = report;
    changed();
    arrived('page');
  } else if (cover && !cover.isDestroyed() && event.sender === cover.webContents) {
    state.received = report.received;
    changed();
    arrived('cover');
  }
});

const reported = which => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`the ${which} page did not report`)), 10_000);
  arrived = from => { if (from === which) { clearTimeout(timer); arrived = () => undefined; resolve(); } };
});

async function reset() {
  state.page = null;
  load += 1;
  const page = reported('page');
  await main.loadFile(path.join(__dirname, 'page.html'), { query: { load: String(load) } });
  await page;
}

function uncover() {
  if (cover && !cover.isDestroyed()) cover.destroy();
  cover = null;
  state.received = {};
  changed();
}

// Lies over the given bounds without taking the focus. It is not kept on top, so raising the covered window uncovers it.
async function place(bounds) {
  uncover();
  // On Linux Electron takes a window that cannot be focused out of the window manager's hands and keeps it on top.
  cover = makeWindow({ focusable: process.platform === 'linux', title: `${title} Cover` });
  const shown = reported('cover');
  await cover.loadFile(path.join(__dirname, 'cover.html'));
  await shown;
  cover.setBounds(bounds);
  cover.showInactive();
  cover.moveTop();
}

async function saveClipboard() {
  try {
    const items = await clipboard.read();
    const copy = [];
    for (const item of items) {
      const record = {};
      for (const type of item.types) {
        try { record[type] = await item.getType(type); } catch { /* A type that cannot be read cannot be put back. */ }
      }
      if (Object.keys(record).length) copy.push(record);
    }
    saved = copy;
  } catch { saved = null; }
}

async function restoreClipboard() {
  if (saved === null) return;
  const copy = saved;
  saved = null;
  try {
    if (!copy.length) clipboard.clear();
    else await clipboard.write(copy.map(record => new ClipboardItem(record)));
  } catch (error) { console.error(`the clipboard could not be restored: ${error}`); }
}

async function leave() {
  await restoreClipboard();
  app.exit(0);
}

async function answer(command) {
  if (command.op === 'reset') {
    await reset();
    return { bounds: main.getBounds() };
  }
  if (command.op === 'place') {
    await place(command.bounds);
    return {};
  }
  if (command.op === 'uncover') {
    uncover();
    return {};
  }
  if (command.op === 'look' && covering) {
    return { covered: cover !== null && !cover.isDestroyed() && cover.isVisible() };
  }
  if (command.op === 'look') {
    return {
      clipboard: await clipboard.readText(),
      active: BrowserWindow.getFocusedWindow() !== null,
    };
  }
  if (command.op === 'quit') {
    await restoreClipboard();
    return {};
  }
  throw new Error(`unknown command ${command.op}`);
}

app.on('window-all-closed', () => undefined);

app.whenReady().then(async () => {
  if (!covering) {
    await saveClipboard();
    await clipboard.writeText(sentinel);
    main = makeWindow({ title });
    await reset();
    main.showInactive();
    if (process.platform === 'darwin') app.setActivationPolicy('regular');
    main.on('closed', () => void leave());
  }

  let last = 0;
  let busy = false;
  setInterval(async () => {
    if (parent) { try { process.kill(parent, 0); } catch { await leave(); return; } }
    if (busy) return;
    let command;
    try { command = JSON.parse(fs.readFileSync(file('command.json'), 'utf8')); } catch { return; }
    if (command.id <= last) return;
    last = command.id;
    busy = true;
    try { write('reply.json', { id: command.id, ...await answer(command) }); }
    catch (error) { write('reply.json', { id: command.id, error: String(error) }); }
    finally { busy = false; }
    if (command.op === 'quit') app.exit(0);
  }, 30);
  write('ready.json', { pid: process.pid });
}).catch(async error => {
  console.error(error);
  await restoreClipboard();
  app.exit(1);
});
