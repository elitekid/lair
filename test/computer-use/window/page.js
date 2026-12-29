// Every change is reported. `data` is what the contract test compares; a step may change only what it says.
const $ = id => document.getElementById(id);
const data = {
  fields: { fullName: '', email: '', city: '', koName: '', koNick: '', koMemo: '', password: '', reason: '' },
  news: false, shipping: 'standard', country: 'Japan', volume: '20',
  added: [],
  order: ['Alpha task', 'Bravo task', 'Charlie task'],
  strokes: [],
  hits: { magenta: 0, orange: 0, cyan: 0 },
  dialogOpen: false,
  scrolledFar: false,
  entries: [],
  counts: {},
};
/** Seen, not compared. */
const info = { misses: 0 };
const keys = new Set();
const buttons = new Set();
const load = Number(new URLSearchParams(location.search).get('load'));

const report = () => window.contract.report({ load, data, info, held: { keys: [...keys], buttons: [...buttons] } });
const bump = name => { data.counts[name] = (data.counts[name] || 0) + 1; };
const status = (id, text) => { $(id).textContent = text; };
const click = (id, action) => $(id).addEventListener('click', () => { action(); report(); });

// Keys and buttons that are down.
const typing = event => Boolean(event.target.closest?.('input, textarea'));
addEventListener('keydown', event => {
  // macOS sends no keyup for a key released while Command is down, so such a key cannot be followed.
  if (event.metaKey && !event.code.startsWith('Meta')) return;
  // Typed characters without a physical key (Windows sends them so) cannot be held; their keyup has no name.
  if (!event.code) return;
  keys.add(event.code);
  // A space typed into a field is part of the text; only one pressed elsewhere is counted.
  if (event.code === 'Space' && !event.repeat && !typing(event)) bump('spaceDown');
  report();
}, true);
addEventListener('keyup', event => {
  keys.delete(event.code);
  if (event.code === 'Space' && !typing(event)) bump('spaceUp');
  report();
}, true);
// Pointer events, because disabled controls do not get every mouse event.
addEventListener('pointerdown', event => { buttons.add(event.button); report(); }, true);
addEventListener('pointerup', event => { buttons.delete(event.button); report(); }, true);
// A drag of the system takes over the pointer. It counts as held until it ends.
addEventListener('pointercancel', () => { buttons.clear(); report(); }, true);
addEventListener('dragstart', () => { buttons.clear(); buttons.add('drag'); report(); }, true);
addEventListener('dragend', () => { buttons.clear(); report(); }, true);
// On Linux text the keyboard layout lacks is entered by pasting it; the fields and the clipboard are checked anyway.
const counted = navigator.platform.startsWith('Linux') ? ['copy', 'cut'] : ['copy', 'cut', 'paste'];
for (const type of counted) addEventListener(type, () => { bump(type); report(); }, true);

for (const field of document.querySelectorAll('[data-field]')) {
  field.addEventListener('input', () => { data.fields[field.dataset.field] = field.value; report(); });
}

click('save', () => { bump('save'); status('saveStatus', 'Profile saved'); });
click('koSave', () => { bump('koSave'); status('koStatus', '저장 완료'); });
click('signIn', () => { bump('signIn'); status('signStatus', 'Signed in'); });

$('news').addEventListener('change', () => { data.news = $('news').checked; bump('newsChange'); report(); });
for (const radio of document.querySelectorAll('input[name=shipping]')) {
  radio.addEventListener('change', () => { data.shipping = radio.value; bump('shippingChange'); report(); });
}
$('country').addEventListener('change', () => { data.country = $('country').value; bump('countryChange'); report(); });
click('apply', () => { bump('apply'); status('optionStatus', 'Options applied'); });

for (const type of ['input', 'change']) {
  $('volume').addEventListener(type, () => {
    data.volume = $('volume').value;
    status('volumeStatus', `Volume set to ${data.volume}`);
    report();
  });
}

for (const button of document.querySelectorAll('[data-delete]')) {
  button.addEventListener('click', () => {
    bump(`delete${button.dataset.delete}`);
    status('deleteStatus', `Deleted ${button.dataset.delete}`);
    report();
  });
}

click('add', () => {
  bump('add');
  data.added = [...$('fruits').selectedOptions].map(option => option.value);
  status('addStatus', `Added ${data.added.length} items`);
});

click('openDialog', () => { bump('dialogOpen'); data.dialogOpen = true; $('dialog').showModal(); });
click('confirm', () => { bump('confirm'); $('dialog').close(); status('dialogStatus', 'Dialog confirmed'); });
click('cancel', () => { bump('cancel'); $('dialog').close(); });
$('dialog').addEventListener('close', () => { data.dialogOpen = false; report(); });

// Drag to reorder: dropped on the upper half of an item it goes before it, on the lower half after it.
let dragged = null;
for (const item of $('tasks').children) {
  item.addEventListener('dragstart', event => { dragged = item; event.dataTransfer.setData('text/plain', item.textContent); });
  item.addEventListener('dragover', event => event.preventDefault());
  item.addEventListener('drop', event => {
    event.preventDefault();
    if (!dragged || dragged === item) return;
    const box = item.getBoundingClientRect();
    item[event.clientY < box.top + box.height / 2 ? 'before' : 'after'](dragged);
    dragged = null;
    data.order = [...$('tasks').children].map(entry => entry.textContent);
    bump('reorder');
    status('orderStatus', `Order: ${data.order.join(', ')}`);
    report();
  });
}

// The drawing area records the path of the pointer while its button is down, in its own pixels.
let stroke = null;
const draw = $('draw').getContext('2d');
const place = (canvas, event) => {
  const box = canvas.getBoundingClientRect();
  return [Math.round(event.clientX - box.left), Math.round(event.clientY - box.top)];
};
$('draw').addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  $('draw').setPointerCapture(event.pointerId);
  stroke = [place($('draw'), event)];
});
$('draw').addEventListener('pointermove', event => {
  if (!stroke) return;
  const from = stroke[stroke.length - 1];
  const to = place($('draw'), event);
  stroke.push(to);
  draw.beginPath();
  draw.moveTo(...from);
  draw.lineTo(...to);
  draw.stroke();
});
$('draw').addEventListener('pointerup', event => {
  if (!stroke) return;
  stroke.push(place($('draw'), event));
  data.strokes.push(stroke);
  stroke = null;
  status('drawStatus', `Stroke ${data.strokes.length} recorded`);
  report();
});

// Moving targets with fixed starting places and speeds.
const radius = 15;
const colors = { magenta: '#ff00cc', orange: '#ff8800', cyan: '#00cccc' };
const balls = [
  ['magenta', 40, 40, 46, 31], ['magenta', 120, 130, -38, 42], ['magenta', 200, 50, 33, -47],
  ['magenta', 280, 120, -52, -29], ['magenta', 320, 40, -30, 50], ['orange', 180, 110, 41, 36],
  ['cyan', 80, 90, 35, -33], ['cyan', 240, 150, -44, 27], ['cyan', 150, 30, 28, 45],
].map(([color, x, y, vx, vy]) => ({ color, x, y, vx, vy, hit: false }));
const targets = $('targets').getContext('2d');
let before = performance.now();
function move(now) {
  const step = Math.min(0.05, (now - before) / 1000);
  before = now;
  targets.clearRect(0, 0, 360, 180);
  for (const ball of balls) {
    if (ball.hit) continue;
    ball.x += ball.vx * step;
    ball.y += ball.vy * step;
    if (ball.x < radius || ball.x > 360 - radius) { ball.vx = -ball.vx; ball.x = Math.max(radius, Math.min(360 - radius, ball.x)); }
    if (ball.y < radius || ball.y > 180 - radius) { ball.vy = -ball.vy; ball.y = Math.max(radius, Math.min(180 - radius, ball.y)); }
    targets.fillStyle = colors[ball.color];
    targets.beginPath();
    targets.arc(ball.x, ball.y, radius, 0, Math.PI * 2);
    targets.fill();
  }
  requestAnimationFrame(move);
}
requestAnimationFrame(move);
$('targets').addEventListener('pointerdown', event => {
  const [x, y] = place($('targets'), event);
  // The ball drawn last lies on top. A few pixels of slack cover the time between the picture and the click.
  const ball = balls.findLast(entry => !entry.hit && Math.hypot(entry.x - x, entry.y - y) <= radius + 3);
  if (!ball) { info.misses += 1; report(); return; }
  ball.hit = true;
  data.hits[ball.color] += 1;
  if (ball.color === 'magenta' && balls.every(entry => entry.color !== 'magenta' || entry.hit)) status('targetStatus', 'All targets cleared');
  if (ball.color === 'orange') status('orangeStatus', 'Orange target hit');
  report();
});

click('prepare', () => {
  bump('prepare');
  setTimeout(() => { $('collect').disabled = false; status('jobStatus', 'Ready to collect'); report(); }, 300);
});
click('collect', () => { bump('collect'); status('jobStatus', 'Collected'); });
click('order', () => { bump('order'); status('jobStatus', 'Order submitted'); });

for (let i = 1; i <= 40; i += 1) {
  const button = document.createElement('button');
  button.textContent = `Entry ${String(i).padStart(2, '0')}`;
  button.addEventListener('click', () => {
    data.entries.push(button.textContent);
    status('entryStatus', `Picked ${button.textContent}`);
    report();
  });
  $('entries').append(button);
}
$('entries').addEventListener('scroll', () => {
  const far = $('entries').scrollTop > 500;
  if (far !== data.scrolledFar) { data.scrolledFar = far; report(); }
});

report();
