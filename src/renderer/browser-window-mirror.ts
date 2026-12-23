/** Mirror the main window's root attributes and styles in the detached browser window's document. */

/** Maximum wait for the child document to load all styles */
const CHILD_STYLE_WAIT_MS = 4000;

/** Copy HTML attributes and body classes used by app.css selectors, including data-theme, data-ui-style, lang and font size. */
export function mirrorRoot(from: Document, to: Document) {
  const source = from.documentElement;
  const target = to.documentElement;
  for (const attr of Array.from(target.attributes)) if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  for (const attr of Array.from(source.attributes)) if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  const classes = `${from.body.className} browser-window-body`.trim();
  if (to.body.className !== classes) to.body.className = classes;
}

/** Mirror stylesheet links and styles from the main head into the child head. Replace only changed styles and resolve once all new links load. */
export function mirrorStyles(from: Document, to: Document, signature: { value: string }): Promise<void> {
  const sources = Array.from(from.head.querySelectorAll('link[rel="stylesheet"], style'));
  const next = sources.map(element => element.outerHTML).join('\n');
  if (next === signature.value) return Promise.resolve();
  signature.value = next;
  for (const old of Array.from(to.head.querySelectorAll('[data-browser-window-style]'))) old.remove();
  const loading: Promise<void>[] = [];
  for (const source of sources) {
    const copy = to.importNode(source, true) as HTMLElement;
    copy.dataset.browserWindowStyle = '1';
    if (copy instanceof to.defaultView!.HTMLLinkElement) {
      loading.push(new Promise<void>(resolve => {
        copy.addEventListener('load', () => resolve());
        copy.addEventListener('error', () => resolve());
      }));
    }
    to.head.append(copy);
  }
  return Promise.race([Promise.all(loading).then(() => undefined), new Promise<void>(resolve => setTimeout(resolve, CHILD_STYLE_WAIT_MS))]);
}
