// Shared editor ID for opening in the default browser. It is absent from the installed editor list.
export const BROWSER_EDITOR_ID = 'browser';
// Editor ID for the app picker. Only the local desktop backend accepts it because the dialog opens on that machine. Remote connections reject it.
export const CHOOSE_EDITOR_ID = 'choose';
// Shared UI and backend test for files a browser can open (html and htm).
export const HTML_FILE_PATTERN = /\.html?$/i;
