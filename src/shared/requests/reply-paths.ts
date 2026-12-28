// Path links in replies are drawn as links only after the backend confirms that a click opens something.

/** Links checked by one request. The screen splits longer lists. */
export const REPLY_PATH_CHECK_MAX = 100;

export interface ReplyPathItem { turnId: string; path: string; delegationId?: string }

export type ReplyPathRequest =
  /** Check which written paths of one conversation open. Screen-internal: it only decides how links are drawn. */
  { kind: 'reply-paths-check'; sessionId: string; items: ReplyPathItem[];
    /** @gatewayOnly False when a remote caller may not open files outside the workspace. */
    remoteOutsideOk?: boolean };

/** true: opens one file. 'folder': opens a folder listing. A list: a written group such as docs/{ko,en}.md, one path per file found. false: nothing to open. */
export type ReplyPathState = boolean | 'folder' | string[];

export interface ReplyPathsChecked { states: ReplyPathState[] }
