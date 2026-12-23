// Methods exclusive to the web workspace bridge.
// src/renderer narrows window.lair to show buttons only for available methods. src/web exposes them only on connections advertising support.
import type { ProjectSourceList } from './contracts';

/** 'source-upload' uploads one selected client file as a host project source copy and returns the updated list. */
export interface SourceUploadBridge {
  uploadSourceFile?(projectId: string, file: File): Promise<ProjectSourceList>;
}

/** 'browser-record-export' downloads the same single HTML recording as desktop and returns its filename or null on cancellation or failure. */
export interface BrowserRecordExportBridge {
  exportBrowserRecord?(sessionId: string, turnId: string): Promise<string | null>;
}

/** Narrow window.lair.browser for 'remote-browser-library' to retrieve completed browser downloads on this device and return the filename. */
export interface BrowserLibraryReceiveBridge {
  downloadReceive?(projectKey: string, id: string): Promise<string>;
  /** After reconnection, refresh open libraries, bookmark tables and save preference caches once for missed changes. Returns an unsubscribe function. */
  onLibraryResync?(listener: () => void): () => void;
}
