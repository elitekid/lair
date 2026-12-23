// Activity and approval titles use appActions.name.<full action name> (e.g. notes.notes-list). Exclude actions covered by the 44 appActions.name.<final kind> keys in app-actions.ts.
import { APP_ACTION_NAMES_CHANGES_EN, APP_ACTION_NAMES_CHANGES_KO } from './changes';
import { APP_ACTION_NAMES_REQUEST_EN, APP_ACTION_NAMES_REQUEST_KO } from './request';
import { APP_ACTION_NAMES_SCREEN_EN, APP_ACTION_NAMES_SCREEN_KO } from './screen';
import { APP_ACTION_NAMES_SMALL_EN, APP_ACTION_NAMES_SMALL_KO } from './small';

export const APP_ACTION_NAMES_KO = {
  ...APP_ACTION_NAMES_SMALL_KO,
  ...APP_ACTION_NAMES_CHANGES_KO,
  ...APP_ACTION_NAMES_REQUEST_KO,
  ...APP_ACTION_NAMES_SCREEN_KO,
} as const;

export const APP_ACTION_NAMES_EN = {
  ...APP_ACTION_NAMES_SMALL_EN,
  ...APP_ACTION_NAMES_CHANGES_EN,
  ...APP_ACTION_NAMES_REQUEST_EN,
  ...APP_ACTION_NAMES_SCREEN_EN,
} as const satisfies Record<keyof typeof APP_ACTION_NAMES_KO, string>;
