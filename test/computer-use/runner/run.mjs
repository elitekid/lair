import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(import.meta.dirname, 'test-'));
const source = resolve('src/computer-use/runner.ts');
const fake = join(import.meta.dirname, 'fake.mjs');
const events = join(dir, 'events.txt');
const bundle = join(dir, 'runner.cjs');

async function build() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    // A delegated copy can have no node_modules. Run the same tests with
    // Node's built-in TypeScript loader and the same native-module substitution.
    console.warn('esbuild unavailable, testing unbundled TypeScript with Node');
    const loader = join(dir, 'load.mjs');
    writeFileSync(loader, `
      import { registerHooks } from 'node:module';
      globalThis.__filename = process.argv[1];
      registerHooks({
        resolve(name, context, next) {
          if (name === './native') return next(${JSON.stringify(pathToFileURL(fake).href)}, context);
          return next(name.startsWith('.') ? name + '.ts' : name, context);
        },
      });
    `);
    return ['--import', pathToFileURL(loader).href, source];
  }
  await esbuild.build({
    entryPoints: [source], outfile: bundle, bundle: true, format: 'cjs', platform: 'node',
    plugins: [{
      name: 'fake-computer',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/native$/ }, () => ({ path: fake }));
      },
    }],
  });
  return [bundle];
}

function helper(args, gtk = false) {
  writeFileSync(events, '');
  const child = spawn(process.execPath, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', EVENTS: events, GTK: gtk ? '1' : '0' },
  });
  const exit = once(child, 'exit');
  const queue = [];
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) queue.push(JSON.parse(line));
  });
  const trace = () => readFileSync(events, 'utf8').trim().split('\n');
  async function until(test, ms = 3000) {
    const end = performance.now() + ms;
    while (!test()) {
      if (performance.now() > end || child.exitCode !== null) {
        assert.fail(JSON.stringify({ queue, trace: trace().slice(-25), exit: child.exitCode }));
      }
      await delay(5);
    }
  }
  async function next(ev, ms) {
    await until(() => queue.length, ms);
    const message = queue.shift();
    assert.equal(message.ev, ev, JSON.stringify(message).slice(0, 500));
    return message;
  }
  function send(op, fields = {}) {
    child.stdin.write(JSON.stringify({ op, ...fields }) + '\n');
  }
  const feed = text => send('feed', { text });
  function start(text) {
    send('start');
    feed(text + '\n');
    send('end');
  }
  function run(text) {
    start(text);
    return next('result');
  }
  async function state(image = 'auto', readonly) {
    send('state', { image, readonly });
    return next('state');
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2200);
    try {
      assert.deepEqual(await exit, [0, null]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { child, trace, send, feed, start, run, state, next, until, close };
}

async function exercise(h) {
  const { trace, send, feed, start, run, state, next, until } = h;
  assert.equal((await next('ready')).protocol, 2);
  assert.deepEqual(await state(), {
    ev: 'state', app: '(none)', title: '', size: '0x0', count: 0,
    tree: 'No app to work in: none was opened yet, or it has quit. Start with app(name) or open(name).',
  });
  assert.match((await run('click(1, 2);')).log, /no app to work in/);
  send('start');
  feed('Now the second field.\n```js\nopen("Te');
  feed('st");\nlet x = 2;\nconst y = 5;\n');
  await until(() => trace().includes('open Test'));
  feed('if (false) {\n x = 0;\n}\nelse {\nx += y;\n}\nsay(x);\n```\n');
  send('end');
  const first = await next('result');
  assert.equal(first.ran, 5);
  assert.equal(first.log, '7');
  assert.equal((await run('say(x + y);')).log, '12');
  assert.match((await run('const y = 10;\nsay("skipped");')).log, /already been declared/);
  assert.equal((await run('say(typeof process, typeof require, typeof look, typeof confirm);')).log,
    'undefined undefined undefined undefined');
  const stop = await run('say("before");\nsee(); trailing\nsay("after");');
  assert.equal(stop.log, 'before');
  assert.equal(stop.see, true);
  const shot = await state();
  assert.match(shot.tree, /Button Send/);
  assert.equal(shot.size, '180x110');
  assert.equal(shot.image.type, 'image/jpeg');
  assert.equal(shot.image.scale, 1);
  const jpeg = Buffer.from(shot.image.data, 'base64');
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  assert.equal((await run('say(find("Paint").text, color(3,4), settled());')).log, 'Paint #ff0000 true');
  assert.equal((await run('say(near("Send","Name").role);')).log, 'near Send\nButton');
  assert.match((await run('wait("missing", 30);\nsay("ignored");')).log, /not found after 30 ms: missing/);
  const review = await run('key("tab");\ndone("finished");');
  assert.equal(review.done, undefined);
  assert.match(review.log, /not finished yet/);
  assert.match((await state()).tree, /Name/);
  const edited = await run('set("Name", "한글 A 한글 B");\nselectText("한글", "한글 B");\ntype("new");\nsay(find("Name").value);');
  assert.equal(edited.log, '한글 A new B');
  const unproved = await run('set("Name", "Mine");\ndone("sent", "Mine");');
  assert.equal(unproved.done, undefined);
  assert.match(unproved.log, /not finished yet/);
  assert.match((await state()).tree, /Mine/);
  assert.equal((await run('app("Test");\ndone("reviewed");')).done, 'reviewed');
  // Another program's window titles are not told.
  const missing = (await run('app("Nothing");')).log;
  assert.match(missing, /not running; open apps: .*Test/);
  assert.ok(!missing.includes('Build log'), missing);
  assert.match((await run('var secret = "p4ss";\nnope(secret, "p4ss");')).log, /in statement \d+$/m);
  await run('app("build");');
  assert.equal((await state()).title, 'Build log');
  assert.match((await run('app("Test");')).log, /app\(title\) takes another: Test "Build log"/);
  assert.match((await run('click("Raise");\ndone("premature", "Old");')).log, /not finished yet/);
  assert.ok(trace().includes('activate user'));
  await state();
  assert.equal((await run('press("Send");\ndone("sent", "Sent");')).done, 'sent');
  const n = trace().length;
  assert.equal((await run('click("Post");\nkey("cmd+p");\nclick(77, 20);\nkey("a");')).log, '');
  assert.deepEqual(trace().slice(n), [
    'invoke 3', 'post click 45', 'post key ctrl+p', 'post click 102', 'activate test',
    'mouse move 102', 'mouse down 102', 'mouse up 102', 'down a', 'up a', 'let go', 'activate user', 'restore 99,123',
  ]);
  // The user takes the app the program works in: once they leave it, the rest of the program is dropped, and
  // neither catch, finally, later statements nor done() go on with it.
  const took = trace().length;
  start('click("Take");\ntry { key("cmd+d"); } catch (e) { key("cmd+e"); } finally { key("cmd+g"); done("went on", "Sent"); }\nkey("cmd+h");');
  await next('waiting');
  const dropped = await next('result');
  assert.deepEqual(trace().slice(took), ['invoke 4', 'left']);
  assert.equal(dropped.halted, 'user');
  assert.equal(dropped.failed, true);
  assert.equal(dropped.done, undefined);
  assert.match(dropped.log, /used/);
  // A look after it only reads: the front is not moved.
  const looked = trace().length;
  await state('auto', true);
  assert.deepEqual(trace().slice(looked), []);
  const away = trace().length;
  const lost = await run('key("f1");\nkey("f2");\nkey("b");');
  assert.equal(lost.halted, 'user');
  assert.match(lost.log, /another app/);
  assert.deepEqual(trace().slice(away), ['post key f1', 'activate test', 'down f1', 'up f1', 'down f2', 'up f2', 'let go', 'forget raise']);
  // A shortcut of ours that moves the front (a window it closed) is not somebody else: the program goes on behind.
  const closed = trace().length;
  assert.equal((await run('key("f1");\nkey("ctrl+f2");\nkey("b");')).log, '');
  assert.deepEqual(trace().slice(closed), [
    'post key f1', 'activate test', 'down f1', 'up f1', 'down ctrl', 'down f2', 'up f2', 'up ctrl', 'let go', 'forget raise', 'post key b',
  ]);
  assert.match((await run('drag([[3,1],[400,20]], {to:"Build"});')).log, /outside "Build log"/);
  assert.match((await run('keyDown("ctrl");\ndrag([[3,1],[100,20]], {to:"Build"});')).log, /keyUp\(\) first/);
  const across = trace().length;
  assert.equal((await run('drag([[3,1],[100,20]], {to:"Build"});')).log, '');
  const carried = trace().slice(across).filter(line => !line.startsWith('mouse move'));
  assert.deepEqual(carried.slice(0, 5), ['activate test', 'mouse down 28', 'lift build', 'mouse up 125', 'let go']);
  // An option that is not understood drops nothing here, wherever it stands.
  const unknown = trace().length;
  assert.match((await run('drag([[3,1],[100,20]], {into:"Build"}, 100);')).log, /no option into/);
  assert.match((await run('drag([[3,1],[100,20]], {to:"Nowhere"}, 100);')).log, /no other window/);
  // Nor is a modifier, a button or an argument that is not understood.
  assert.match((await run('drag([[3,1],[100,20]], {to:undefined});')).log, /to takes a window title/);
  assert.match((await run('drag([[3,1],[100,20]], {mods:"copy"});')).log, /mods takes/);
  assert.match((await run('drag([[3,1],[100,20]], {mods:["ctrl"]});')).log, /mods takes/);
  assert.match((await run('drag([[3,1],[100,20]], {button:"middle"});')).log, /"left" or "right"/);
  assert.match((await run('drag([[3,1],[100,20]], 500, "Build");')).log, /takes nothing else/);
  assert.match((await run('drag([[3,1],[100,20]], {button:"left"}, {to:"Build"});')).log, /takes nothing else/);
  assert.ok(!trace().slice(unknown).some(line => line.startsWith('mouse down')));
  // A drag into another window that someone else interrupts is not undone over their screen.
  const taken = trace().length;
  assert.equal((await run('drag([[3,1],[38,20]], {to:"Build"});')).halted, 'user');
  const cancelled = trace().slice(taken);
  const lifted = cancelled.findIndex(line => line === 'lift build' || line === 'activate build');
  assert.ok(lifted >= 0, cancelled.join(', '));
  assert.ok(!cancelled.slice(lifted + 1).some(line => /^(activate|lift) |^down escape/.test(line)), cancelled.join(', '));
  await state();
  await run('app("Test");');
  // A held button is let go without moving the pointer when someone else takes the screen.
  const heldFrom = trace().length;
  const cutDrag = await run('drag([[7,1],[100,20]]);');
  assert.equal(cutDrag.halted, 'user');
  assert.ok(trace().slice(heldFrom).some(line => line.startsWith('mouse release')), trace().slice(heldFrom).join(', '));
  assert.ok(!trace().slice(heldFrom).some(line => line.startsWith('mouse up')));
  await state();
  await run('app("Test");');

  const path = join(dir, 'sample.txt');
  const saving = trace().length;
  assert.equal((await run('save(' + JSON.stringify(path) + ');')).log, '');
  // A document that may have a file takes Save As only: a plain save would write that file.
  assert.ok(!trace().slice(saving).includes('post key ctrl+s'));
  assert.equal(readFileSync(path, 'utf8'), 'saved');

  // A button pressed where it was scrolled to counts as input.
  writeFileSync(events + '.far', '');
  const far = await run('click("Far");');
  assert.equal(far.acted, true);
  rmSync(events + '.far');
  // An app the program quit itself does not end the program.
  const quit = await run('key("ctrl+q");\nsleep(500);\nopen("Test");\nsay("back");');
  assert.equal(quit.halted, undefined);
  assert.equal(quit.log, 'back');
  // Input long ago does not ask for it: an app that goes away under a later wait ends the program.
  start('key("f1");\nsleep(4500);\nopen("Test");');
  await delay(3600);
  writeFileSync(events + '.quit', '');
  assert.equal((await next('result', 10000)).halted, 'target');
  rmSync(events + '.quit');
  await run('open("Test");');
  // One that goes away on its own does.
  start('sleep(3200);\nsleep(1500);\nopen("Test");');
  await delay(3600);
  writeFileSync(events + '.quit', '');
  const died = await next('result', 10000);
  assert.equal(died.halted, 'target');
  rmSync(events + '.quit');
  await run('open("Test");');

  // Sent but not confirmed: nothing is sent again and the rest of the program is dropped.
  let from = trace().length;
  const hung = await run('try { press("Hang"); } catch (e) { press("Send"); }\npress("Send");');
  assert.equal(hung.halted, 'uncertain');
  assert.deepEqual(trace().slice(from), ['invoke 6']);
  // A value the field took but does not show is not typed over it again.
  from = trace().length;
  const unseen = await run('type("x");\nfocus("Stuck");\ntype("abc");\npress("Send");');
  assert.equal(unseen.halted, 'uncertain');
  assert.ok(!trace().slice(from).some(line => line.startsWith('down ') || line === 'invoke 2'), trace().slice(from).join(', '));
  // Nor is a text of which only a part went in.
  from = trace().length;
  const partly = await run('type("abc\\tZ!");\npress("Send");');
  assert.equal(partly.halted, 'uncertain', partly.log);
  assert.ok(!trace().slice(from).includes('invoke 2'), trace().slice(from).join(', '));
  // Success words in another window of the same program prove nothing about this one.
  await state();
  const other = await run('press("Other window");\ndone("sent", "All sent");');
  assert.equal(other.done, undefined);
  assert.match(other.log, /not finished yet/);
  await run('key("escape");');
  // A panel that closes without writing does not count as saved because an old file is there.
  const stale = join(dir, 'stale.txt');
  writeFileSync(stale, 'before');
  start('save(' + JSON.stringify(stale) + ');');
  assert.match((await next('result', 10000)).log, /no new stale.txt/);
  // A chooser for a new document is confirmed once, however long it stays.
  from = trace().length;
  start('newDocument("Test");');
  await next('result', 15000);
  assert.equal(trace().slice(from).filter(line => line === 'post key return').length, 1);
  await run('key("escape");');

  for (const [key, statement] of [['q', 'sleep(30000);'], ['w', 'while (true) {}']]) {
    start(`keyDown("${key}");\n${statement}`);
    await until(() => trace().includes('down ' + key));
    if (key === 'q') await next('waiting', 6000);
    else await delay(60);
    const at = performance.now();
    send('abort');
    const result = await next('result', 1000);
    assert.ok(performance.now() - at < 1000);
    assert.match(result.log, /stopped/);
    assert.ok(trace().includes('close up ' + key));
    assert.equal((await run('say(x);')).log, '7');
  }
  assert.equal((await run('open("Test");\nsay(2 + 2);')).log, '4');
  // The last thing read was the chooser; numbers for this window need a look at it, as the app takes after each program.
  await state();
  start('keyDown("e");\ndrag([[1,1],[100,20]], 10000);');
  await until(() => trace().includes('mouse down 26'));
  await h.close();
  assert.ok(trace().includes('close up e'));
  assert.ok(trace().includes('close mouse up'));
}

// Design T01-T03: what was looked at is what gets the input, or nothing does.
async function bound(args) {
  const sent = line => /^(invoke|post click|mouse down|mouse release|down |type |set |insert )/.test(line);
  const cases = [
    ['a dialog nobody asked for takes no numbers', 'modal', 'click(57, 55);', /not the one you last read/],
    ['nor keys', 'modal', 'key("return");', /not the one you last read/],
    ['nor text', 'modal', 'type("hi");', /not the one you last read/],
    ['a name that two buttons read presses neither', 'twin', 'press("Send");', /2 things read "Send"/],
    ['numbers from before a scroll press nothing', '', 'scroll(100);\nclick(57, 55);', /scrolled since/],
    ['a window that comes over before the press gets none', 'cover', 'front();\nclick(57, 55);', /another window would receive it/],
    ['nor the keys', 'cover', 'front();\nkey("return");', /another window would receive it/],
    ['a field that did not take the focus gets no text', 'deaf', 'front();\nset("Name", "ZZ");', /did not take the focus/],
    ['a middle button is not the left one', '', 'click(57, 55, {button:"middle"});', /"left" or "right"/],
    ['a dialog that came while no field had the focus takes no text', 'blur modal', 'front();\ntype("hello");', /not the one you last read/],
    ['a name that two rows read selects neither', 'rows', 'select("Doc");', /2 things read "Doc"/],
  ];
  const failed = [];
  for (const [name, change, text, says] of cases) {
    const h = helper(args);
    try {
      await h.next('ready');
      await h.run('open("Test");');
      await h.state();
      // The focus stays in another field when this one does not take it.
      if (change === 'deaf') await h.run('focus("Stuck");');
      for (const c of change.split(' ').filter(Boolean)) writeFileSync(events + '.' + c, '');
      const from = h.trace().length;
      const result = await h.run(text);
      // focus() itself presses nothing; only what came after the refusal point counts.
      // The click that asks a field for the focus is not the text.
      const went = h.trace().slice(from).filter(line => sent(line) && !(change === 'deaf' && line.startsWith('mouse')));
      assert.match(result.log, says);
      assert.deepEqual(went, []);
    } catch (error) {
      failed.push(`${name}: ${error.message.split('\n').slice(0, 6).join(' ')}`);
    } finally {
      for (const c of change.split(' ').filter(Boolean)) rmSync(events + '.' + c, { force: true });
      await h.close();
    }
  }
  // What has to go through, or has to be told as it was: flags before the program starts, flags set after its first
  // read, the program, and what its result and its input show.
  const through = [
    ['a result the program swallowed stays uncertain', '', '', 'try { press("Hang"); } catch (e) {}',
      r => assert.equal(r.halted, 'uncertain')],
    ['a refusal after a part was typed is not "nothing was sent"', '', '', 'front();\ntype("z\\nb");', r => {
      assert.match(r.log, /only a part/);
      assert.equal(r.halted, 'uncertain');
    }],
    ['the window that was named takes the keys', 'two', '', 'app("Doc B");\nkey("return");',
      (r, at) => assert.ok(at.includes('post key return'), r.log)],
    ['a key that went out before the refusal is not "nothing was sent"', '', '', 'front();\nkey("f3", 3);', r => {
      assert.match(r.log, /only 1 of 3/);
      assert.equal(r.halted, 'uncertain');
    }],
    ['a click that went out before the refusal is not "nothing was sent"', '', 'once', 'front();\nclick(57, 55, {count:2});', r => {
      assert.match(r.log, /only 1 of 2 clicks/);
      assert.equal(r.halted, 'uncertain');
    }],
    ['a program that was started anew takes no numbers', '', 'reborn', 'click(57, 55);', (r, at) => {
      assert.match(r.log, /started anew/);
      assert.ok(!at.some(line => line.startsWith('mouse') || line.startsWith('post click')), at.join(', '));
    }],
    ['a dialog nobody asked for takes no keys after a window was named', 'two', 'modal', 'app("Doc B");\nkey("return");',
      (r, at) => {
        assert.match(r.log, /not the one you last read/);
        assert.ok(!at.includes('post key return'), at.join(', '));
      }],
    ['a window that comes after a launch takes the keys', 'cold', 'modal', 'front();\nkey("return");',
      (r, at) => assert.ok(at.includes('down return'), r.log)],
    ['a tooltip of the program goes when the pointer arrives', '', 'tip', 'front();\nclick(find("Send"));',
      (r, at) => assert.ok(at.some(line => line.startsWith('mouse down')), r.log)],
    // Accessibility would still press, focus or fill what a box of the page lies over.
    ...['click(find("Send"));', 'click(find("Raise"));', 'press("Send");', 'focus("Name");', 'click("Name");',
      'set("Name", "ZZ");', 'front();\nclick(find("Send"));'].map(text =>
      [`nothing goes through a box over an element: ${text}`, '', 'boxed', text, (r, at) => {
        assert.match(r.log, /lies over that element|nothing here reads|not found/i, r.log);
        assert.ok(!at.some(line => /^(invoke|set|insert|type|mouse down|post click)\b/.test(line)), at.join());
      }]),
    ...['boxed', 'edge'].map(box => [`nor by a point, where the box lies (${box})`, '', box, 'click(57, 55);',
      (r, at) => assert.ok(!at.some(line => line.startsWith('invoke')), at.join())]),
    ['a box that may be new since the read refuses a click by numbers on a button', '', 'boxed', 'click(20, 10);',
      (r, at) => {
        assert.match(r.log, /may be new since your last read/, r.log);
        assert.ok(!at.some(line => /^(invoke|mouse down|post click)\b/.test(line)), at.join());
      }],
    ['the same place is clicked once the window was read again', '', 'boxed',
      'try { click(20, 10); } catch (e) {}\nfind("Send");\nclick(20, 10);',
      (r, at) => assert.ok(at.some(line => /^(mouse down|post click)\b/.test(line)), at.join() + r.log)],
  ];
  for (const [name, before, after, text, check] of through) {
    const h = helper(args);
    try {
      await h.next('ready');
      if (before) writeFileSync(events + '.' + before, '');
      await h.run('open("Test");');
      if (!before) await h.state();
      if (after) writeFileSync(events + '.' + after, '');
      const from = h.trace().length;
      check(await h.run(text), h.trace().slice(from));
    } catch (error) {
      failed.push(`${name}: ${error.message.split('\n').slice(0, 6).join(' ')}`);
    } finally {
      for (const c of [before, after]) if (c) rmSync(events + '.' + c, { force: true });
      await h.close();
    }
  }
  // A key that is held goes up, whatever came in between.
  const k = helper(args);
  try {
    await k.next('ready');
    await k.run('open("Test");');
    await k.state();
    const from = k.trace().length;
    k.start('front();\nkeyDown("shift");\nsleep(600);\nkeyUp("shift");');
    await delay(300);
    writeFileSync(events + '.modal', '');
    const result = await k.next('result');
    assert.ok(k.trace().slice(from).includes('up shift'), result.log);
    assert.doesNotMatch(result.log, /ERROR/);
  } catch (error) {
    failed.push('a held key goes up: ' + error.message.slice(0, 200));
  } finally {
    rmSync(events + '.modal', { force: true });
    await k.close();
  }
  // A dialog that comes while text waits for a field gets none of it.
  const w = helper(args);
  try {
    await w.next('ready');
    await w.run('open("Test");');
    await w.state();
    writeFileSync(events + '.blur', '');
    const from = w.trace().length;
    w.start('front();\ntype("hello");');
    await delay(400);
    writeFileSync(events + '.modal', '');
    const result = await w.next('result');
    assert.match(result.log, /not the one you last read/);
    assert.ok(!w.trace().slice(from).some(line => line.startsWith('type ')), result.log);
  } catch (error) {
    failed.push('a dialog that comes while text waits: ' + error.message.slice(0, 200));
  } finally {
    for (const c of ['blur', 'modal']) rmSync(events + '.' + c, { force: true });
    await w.close();
  }
  // What a password field covers does not leave with the picture.
  const s = helper(args);
  try {
    await s.next('ready');
    await s.run('open("Test");');
    const open = await s.state('yes');
    writeFileSync(events + '.secret', '');
    const hidden = await s.state('yes');
    assert.notDeepEqual(hidden.image.data, open.image.data);
  } catch (error) {
    failed.push('a password field is black in the picture: ' + error.message.slice(0, 200));
  } finally {
    rmSync(events + '.secret', { force: true });
    await s.close();
  }
  // A held element is pressed where it is now.
  const h = helper(args);
  try {
    await h.next('ready');
    await h.run('open("Test");');
    await h.state();
    const from = h.trace().length;
    h.start('var send = find("Send");\nsleep(600);\nfront();\nclick(send);');
    await delay(250);
    writeFileSync(events + '.moved', '');
    await h.next('result');
    const at = h.trace().slice(from);
    assert.ok(at.includes('mouse down 45 110'), at.join(', '));
  } catch (error) {
    failed.push('a held element is pressed where it is now: ' + error.message.slice(0, 200));
  } finally {
    rmSync(events + '.moved', { force: true });
    await h.close();
  }
  assert.deepEqual(failed, []);
}

try {
  const args = await build();
  const gtk = helper(args, true);
  try {
    await gtk.next('ready');
    const path = join(dir, 'gtk.txt');
    const saved = await gtk.run('open("Test");\nsave(' + JSON.stringify(path) + ');');
    assert.equal(saved.log, '');
    assert.equal(readFileSync(path, 'utf8'), 'saved');
  } finally {
    await gtk.close();
  }
  await bound(args);
  const h = helper(args);
  try {
    await exercise(h);
    console.log('computer-use runner tests passed');
  } finally {
    if (h.child.exitCode === null && !h.child.killed) await h.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
