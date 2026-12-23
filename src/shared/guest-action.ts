// Guest actions requested by the connection window and handled in the main process by src/desktop/guest-mode.ts. Types only.
import type { RemoteBrowserRequest } from './preview-bridge';

/** Phone protocol 7.3 uses save for a PC folder to store a copy and files for PC files to attach. */
export type HostPickPurpose = 'workspace' | 'new-chat' | 'project' | 'relocate' | 'terminal' | 'backup' | 'restore' | 'import' | 'save' | 'files' | 'folder-root' | 'custom-skill' | 'browse' | 'archive';
export type GuestAction = { kind: 'state' } | { kind: 'hosts' } | { kind: 'switch'; hostId: string } | { kind: 'use-local' } | { kind: 'reconnect' }
  | { kind: 'forget'; hostId: string } | { kind: 'update-address'; hostId: string; address: string; code?: string; password?: string; expectedHostId?: string }
  | { kind: 'reregister'; address: string; code?: string; password?: string } | { kind: 'door'; action: string; args?: unknown }
  | { kind: 'browse'; purpose: HostPickPurpose; path?: string; /** Include hidden dot folders (browse-hidden capability). */ hidden?: boolean } | { kind: 'pick'; path: string; purpose: HostPickPurpose }
  | { kind: 'backup'; path: string } | { kind: 'restore'; path: string } | { kind: 'import'; folder: string; uploads?: string | null }
  | { kind: 'pair-restart'; build: string; fromResult?: string } | { kind: 'pair-cancel' }
  | { kind: 'update'; action: 'status' | 'check' | 'download' | 'cancel' | 'auto' | 'folder' | 'apply'; on?: boolean }
  | { kind: 'browser'; request: RemoteBrowserRequest }
  /** Download the remote tab as a PDF and open it in the local default PDF viewer (remote-browser-page). Return {name,path}. */
  | { kind: 'browser-print'; tabId: string }
  /** Upload multiple project sources via the local file picker (source-upload). Return null on cancellation or the last ProjectSourceList. */
  | { kind: 'source-upload'; projectId: string }
  /** Export browser actions through the local save dialog (browser-record-export). Return the saved name or null on cancellation. */
  | { kind: 'export-browser-record'; sessionId: string; turnId: string };
