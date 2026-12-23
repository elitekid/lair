// Keep one logo source. build.mjs and build-web.mjs fill these HTML placeholders at build time.
//  - <!--lair:wordmark--> renders the wordmark with "ai" in the brand color.
//  - <!--lair:logo--> includes dark and light bubbles and outlined lettering from assets/logo. app.css shows one version.
//  - <!--lair:mark--> uses both bubbles from assets/icon/mark.svg (40-unit viewBox). The rear bubble inherits the text color via class="fg".
import { readFile } from 'node:fs/promises';

const WORDMARK = 'L<span class="ai">ai</span>r';

export async function fillBrand(html) {
  let out = html.replaceAll('<!--lair:wordmark-->', WORDMARK);
  if (out.includes('<!--lair:veil-logo-->')) {
    const logo = async theme => {
      let index = 0;
      return (await readFile(`assets/logo/lair-logo-transparent-${theme}.svg`, 'utf8')).trim()
        .replace('<svg ', `<svg class="lair-logo lair-veil-logo is-${theme}-only" focusable="false" `)
        // CSS transforms override SVG transform attributes, so animate .mark on a wrapper around the positioning group.
        .replace('<g transform=', '<g class="mark"><g transform=')
        .replace(/<path /g, () => { const n = ++index; return `<path class="${n <= 2 ? `b${n}` : `l${n - 2}`}" `; })
        .replace('</g>', '<circle class="dot d1" cx="10" cy="13.2" r="1.35"/><circle class="dot d2" cx="14" cy="13.2" r="1.35"/><circle class="dot d3" cx="18" cy="13.2" r="1.35"/></g></g>');
    };
    out = out.replaceAll('<!--lair:veil-logo-->', await logo('dark') + await logo('light'));
  }
  if (out.includes('<!--lair:logo-->')) {
    const logo = async (name, theme) => (await readFile(`assets/logo/lair-logo-transparent-${name}.svg`, 'utf8')).trim()
      .replace('<svg ', `<svg class="lair-logo is-${theme}-only" focusable="false" `);
    out = out.replaceAll('<!--lair:logo-->', await logo('dark', 'dark') + await logo('light', 'light'));
  }
  if (!out.includes('<!--lair:mark-->')) return out;
  const shapes = [...(await readFile('assets/icon/mark.svg', 'utf8')).matchAll(/<path d="([^"]+)" fill="([^"]+)"\/>/g)];
  if (shapes.length !== 2) throw new Error('assets/icon/mark.svg 에서 말풍선 두 개를 찾지 못했어.');
  const [back, front] = shapes;
  return out.replaceAll('<!--lair:mark-->', `<path class="fg" d="${back[1]}"/><path d="${front[1]}" fill="${front[2]}"/>`);
}
