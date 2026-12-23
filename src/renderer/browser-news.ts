// Browser button indicator on the project toolbar, moved from browser-panel.ts. Show when the agent starts using the browser while another tool is visible. Clear when viewing the browser tab.
let news = false;

export function setNews(value: boolean): void {
  news = value;
  paintNews();
}

/** Update the Browser button created by projectTabs at the toolbar end to show a dot. */
function paintNews(): void {
  for (const element of Array.from(document.querySelectorAll('.project-tab[data-tab="browser"]'))) element.classList.toggle('has-news', news);
}

export function browserHasNews(): boolean { return news; }
