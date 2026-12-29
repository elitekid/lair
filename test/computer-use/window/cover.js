// The window on top must receive no input at all.
const received = {};
const report = () => window.contract.report({ received });
for (const type of ['mousedown', 'mouseup', 'click', 'keydown', 'wheel', 'drop']) {
  addEventListener(type, () => { received[type] = (received[type] || 0) + 1; report(); }, true);
}
report();
