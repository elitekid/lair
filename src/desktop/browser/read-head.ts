import type { BrowserCall, BrowserResult } from '../../shared/preview-agent';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';

/** Format the URL and title header from pageOf's redacted page. Flatten the title to one line and limit to 200 characters. */
export const readHeadText = (page: NonNullable<BrowserResult['page']>, language: BrowserCall['language']): string =>
  engineText(RT.readHead, language)(page.url, page.title.replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''));
