// Shared neutral directory names for conversations without folders.
// src/backend/no-folder.ts and src/renderer/state.ts handle detection using these constants.

/** Root under app data for per-conversation directories at <data>/no-folder-chats/<conversation directory>. */
export const NO_FOLDER_CHATS_DIR = 'no-folder-chats';

/** Former shared directory (<data>/no-folder-cwd), used only to identify legacy records and schedules. */
export const NO_FOLDER_LEGACY_DIR = 'no-folder-cwd';
