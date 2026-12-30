// Keep app.<kind> AI argument types and effects outside remote fingerprint files. See ./history-actions.ts for history.
// src/host/request-gate.ts imports only legacy record, capture and storage tables to keep update status, shortcuts and close behavior local.
import type { FileTarget } from '../contracts';
import type { SpeechModelId, SpeechWord } from '../speech-types';

/** Post-restore legacy record folder effects shared by the remote gateway and app settings. */
export const RESTORE_LEFTOVER_CHANNELS = {
  'lair:list-restore-leftovers': 'view',
  'lair:remove-restore-leftover': 'change',
} as const satisfies Record<string, 'view' | 'change'>;

/**
 * Screen capture and recording effects. capture-state is an AI-only read without window IPC.
 * src/host/request-gate.ts maps this subset to remote access levels. APP_SETTING_CHANNELS also spreads it to avoid duplicate definitions.
 */
export const CAPTURE_APP_CHANNELS = {
  'lair:capture-state': 'view',
  'lair:board-list-windows': 'view',
  'lair:board-capture-screen': 'change',
  'lair:board-record': 'change',
  'lair:board-record-stop': 'change',
  'lair:board-record-retry': 'change',
  'lair:board-record-cancel': 'change',
  'lair:board-open-capture-permission': 'change',
} as const satisfies Record<string, 'view' | 'change'>;

/**
 * Effects for path arguments replacing save, selection and confirmation dialogs, secret removal, remote shutdown, printing and imports.
 * records-*, remote-disable and remote-enable are AI-only without window IPC. The remote gateway maps this table separately.
 * records-result continues reading import results. records-restore-inspect previews a restore and records-restore schedules it.
 */
export const OUTPUT_APP_CHANNELS = {
  'lair:save-capture': 'change',
  'lair:copy-capture': 'change',
  'lair:save-file-copy': 'change',
  'lair:save-version-copy': 'change',
  'lair:export-session': 'change',
  'lair:note-export': 'change',
  'lair:delegation-export': 'change',
  'lair:save-diagnostics': 'change',
  'lair:board-add-image': 'change',
  'lair:provider-key-clear': 'change',
  'lair:mcp-secret-clear': 'change',
  'lair:link-handler-set': 'change',
  'lair:remote-disable': 'change',
  'lair:remote-enable': 'change',
  'lair:browser-print': 'change',
  'lair:browser-pdf': 'change',
  'lair:records-backup': 'change',
  'lair:records-import-inspect': 'view',
  'lair:records-import': 'change',
  'lair:records-result': 'view',
  'lair:records-restore-inspect': 'view',
} as const satisfies Record<string, 'view' | 'change'>;

/** This table explicitly assigns view (read) or change (write) to settings and status channels independently of prefixes. */
export const APP_SETTING_CHANNELS = {
  'lair:browser-attach-image': 'change',
  'lair:browser-attach-tab': 'change',
  'lair:browser-attach-check': 'view',
  'lair:browser-continue-certificate': 'change',
  'lair:browser-share': 'change',
  'lair:browser-takeover': 'change',
  'lair:browser-allow-blocked': 'change',
  'lair:browser-permission-answer': 'change',
  'lair:browser-login-answer': 'change',
  'lair:browser-login-states': 'view',
  'lair:browser-vault-list': 'view',
  'lair:browser-vault-delete': 'change',
  'lair:browser-vault-code': 'change',
  'lair:browser-vault-code-remove': 'change',
  'lair:browser-profile-get': 'view',
  'lair:browser-profile-save': 'change',
  'lair:browser-profile-remove': 'change',
  'lair:browser-profile-fill-preview': 'view',
  'lair:browser-profile-fill': 'change',
  'lair:browser-import-sources': 'view',
  'lair:browser-import-pick': 'change',
  'lair:browser-import-start': 'change',
  'lair:browser-import-delete-file': 'change',
  'lair:provider-key-set': 'change',
  'lair:mcp-secret-set': 'change',
  'lair:remote-connect': 'change',
  'lair:remote-ssh-register': 'change',
  'lair:remote-cloudflare-save-token': 'change',
  'lair:records-restore': 'change',
  'lair:restart': 'change',
  'lair:update-apply': 'change',
  'lair:restart-cancel': 'change',
  'lair:remote-device-full': 'change',
  'lair:remote-screen-on': 'change',
  'lair:remote-nearby': 'view',
  'lair:remote-answer': 'change',
  'lair:remote-pairing-code': 'change',
  'lair:remote-reconnect': 'change',
  'lair:remote-update-address': 'change',
  'lair:remote-reregister': 'change',
  'lair:browser-import-cancel': 'change',

  'lair:runner-status': 'view',
  'lair:runner-register': 'change',
  'lair:update-status': 'view',
  'lair:ui-theme': 'view',
  'lair:close-behavior': 'view',
  'lair:set-close-behavior': 'change',
  'lair:capture-shortcut-get': 'view',
  'lair:capture-shortcut-set': 'change',
  ...CAPTURE_APP_CHANNELS,
  ...OUTPUT_APP_CHANNELS,
  'lair:build-diagnostics': 'view',
  'lair:provider-key-status': 'view',
  'lair:mcp-secret-status': 'view',
  'lair:browser-storage-mode': 'view',
  'lair:update-check': 'change',
  'lair:update-download': 'change',
  'lair:update-cancel': 'change',
  'lair:remote-devices': 'view',
  'lair:remote-device-rename': 'change',
  'lair:remote-device-view-only': 'change',
  'lair:remote-device-revoke': 'change',
  'lair:remote-screen-off': 'change',
  'lair:remote-screen-kick': 'change',
  'lair:remote-host-rename': 'change',
  'lair:remote-tailscale-serve': 'change',
  'lair:remote-tailscale-state': 'view',
  'lair:remote-tailscale-up': 'change',
  'lair:remote-ssh-status': 'view',
  'lair:remote-ssh-enable': 'change',
  'lair:remote-ssh-allow-network': 'change',
  'lair:remote-ssh-keys': 'view',
  'lair:remote-ssh-key-add': 'change',
  'lair:remote-ssh-key-remove': 'change',
  'lair:remote-ssh-connect': 'change',
  'lair:remote-cloudflare-status': 'view',
  'lair:remote-cloudflare-install': 'change',
  'lair:remote-cloudflare-login': 'change',
  'lair:remote-cloudflare-create': 'change',
  'lair:remote-cloudflare-start': 'change',
  'lair:remote-cloudflare-stop': 'change',
  'lair:remote-cloudflare-delete': 'change',
  'lair:remote-status': 'view',
  'lair:remote-check': 'view',
  'lair:remote-host-options': 'change',
  'lair:remote-device-revoke-all': 'change',
  'lair:remote-host-forget': 'change',
  'lair:remote-ssh-public-key': 'view',
  'lair:remote-ssh-key-create': 'change',
  'lair:remote-open-permission-settings': 'change',
  'lair:dictation-model-status': 'view',
  'lair:dictation-model-download': 'change',
  'lair:dictation-model-delete': 'change',
  'lair:dictation-model-cancel': 'change',
  'lair:dictation-model-select': 'change',
  'lair:dictation-model-test': 'change',
  'lair:dictation-settings': 'change',
  ...RESTORE_LEFTOVER_CHANNELS,
  // Stage backgrounds, imported icons and notice files in memory for 10 minutes with read access. Only screen.theme-background and screen.theme-icons change the theme.
  'lair:theme-asset-stage': 'view',
  'lair:theme-export-file': 'change',
  'lair:theme-import-file-inspect': 'view',
  'lair:theme-import-file': 'change',
} as const satisfies Record<string, 'view' | 'change'>;

/** app.board-capture-screen and app.board-record targets use global local-machine DIPs. List displays via app.capture-state. src/desktop/capture-target.ts resolves and validates targets. */
export type CaptureAiTarget =
  /** Entire display, defaulting to primary when displayId is absent. */
  | { kind: 'display';
      /** Display ID from capture-state displays. Defaults to the primary display. */
      displayId?: string }
  /** One window. */
  | { kind: 'window';
      /** Window ID from board-list-windows windows. */
      windowId: string }
  /** Rectangle within one display. Supply exactly one of rect and strip. */
  | { kind: 'area';
      /** Display ID from capture-state displays. Defaults to the primary display. */
      displayId?: string;
      /** Rectangle in global DIPs. Reject undersized rectangles or ones spanning more than one display or outside the display. */
      rect?: { x: number; y: number; width: number; height: number };
      /** One reserved strip on the display (taskbar, Dock or menu bar). Reject edges without a strip. */
      strip?: 'top' | 'bottom' | 'left' | 'right' };


/**
 * AI app.<kind> argument types. Remove 'lair:' from the IPC channel to obtain kind.
 * scripts/build-app-actions.mjs uses doc comments for model descriptions. Call actions without arguments with {}.
 */
export type AppSettingAppAction =
  /** Validate the backup folder and schedule restoration and restart after all requests finish. Back up current records before restoring. Cancel with restart-cancel. */
  | { kind: 'records-restore';
      /** Absolute path to the backup folder to restore. */
      path: string }
  /** Schedule an app restart after all running requests finish. Keep the schedule in memory only. Cancel with restart-cancel. */
  | { kind: 'restart' }
  /** Schedule installation of a downloaded update after all running requests finish. Reject if no update is ready. */
  | { kind: 'update-apply' }
  /** Cancel a scheduled restart, update installation or restore. */
  | { kind: 'restart-cancel' }
  /** Grant full access to a registered read-only device. */
  | { kind: 'remote-device-full';
      /** ID of the registered device to upgrade. */
      deviceId: string }
  /** Enable remote screen sharing on this computer. */
  | { kind: 'remote-screen-on' }
  /** Query Tailscale computers, SSH candidates and connection permission requests. locator is a six-digit number and offset resumes reading. */
  | { kind: 'remote-nearby'; locator?: string; offset?: number }
  /** Respond to a connection request from another account. */
  | { kind: 'remote-answer'; id: string; allow: boolean }
  /** Generate a new remote registration code. For confidentiality, omit it from the response and display it in local settings. */
  | { kind: 'remote-pairing-code' }
  /** Reconnect to a linked computer. */
  | { kind: 'remote-reconnect';
      hostId: string }
  /** Change the target computer's address. */
  | { kind: 'remote-update-address';
      hostId: string;
      address: string;
      expectedHostId?: string;
      code?: string;
      password?: string }
  /** Register again with a linked computer. */
  | { kind: 'remote-reregister';
      hostId: string;
      address: string;
      code?: string;
      password?: string }
  /** Cancel the current import. */
  | { kind: 'browser-import-cancel';
      token?: string }
  /** Read launch-at-login status, the active local task count and the last gap in execution. */
  | { kind: 'runner-status' }
  /** Enable or disable launching Lair at OS login on this computer. */
  | { kind: 'runner-register';
      /** Register if true or unregister if false. */
      on: boolean }
  /** Read update availability (updateAvailable), download progress and the last error. Schedule installation with app.update-apply. canApply indicates only whether this OS supports in-app installation. */
  | { kind: 'update-status' }
  /** Check for updates as the UI check button does. Remove a downloaded release if the published version changed or disappeared. Reject if updates are disabled or an operation such as checking or downloading is underway. Returns the update-status shape. updateAvailable false means current. canApply indicates installation support only. */
  | { kind: 'update-check' }
  /** Start downloading an available update and return immediately with started:true and download status. Check completion via update-status. Reject if unavailable or already underway. Schedule installation with app.update-apply. */
  | { kind: 'update-download' }
  /** Cancel an ongoing update check or download or a check deferred by another window's update. Status may briefly retain the active phase. Reject if nothing can be cancelled. */
  | { kind: 'update-cancel' }
  /** Read remote access state (door), sharing and viewing status (screen) and active registrations (name, type, OS, access and last connection, with current marking the caller). Exclude keys, registration codes and identities. An empty list with door off is inconclusive. Pass nextOffset as offset to continue. */
  | { kind: 'remote-devices';
      /** Device offset. Pass nextOffset from the result. */
      offset?: number }
  /** Rename a registered remote device. Reject revoked or missing devices. */
  | { kind: 'remote-device-rename';
      /** deviceId from remote-devices. */
      deviceId: string;
      /** New name, 1–80 characters after trimming. */
      name: string }
  /** Downgrade one remote device to read-only, closing its terminal, remote screen and preview connections. Restore access with app.remote-device-full. */
  | { kind: 'remote-device-view-only';
      /** deviceId from remote-devices. */
      deviceId: string }
  /** Revoke a remote device and disconnect it immediately. A person must register it again before reuse. */
  | { kind: 'remote-device-revoke';
      /** deviceId from remote-devices. */
      deviceId: string }
  /** Disable remote screen sharing. Enable it with app.remote-screen-on. */
  | { kind: 'remote-screen-off' }
  /** Disconnect the current remote screen viewer. hadViewer indicates whether anyone was viewing before the call. */
  | { kind: 'remote-screen-kick' }
  /** Rename this remote host. A change restarts remote access, disconnects all devices and invalidates existing registration codes. The same name has no effect. */
  | { kind: 'remote-host-rename';
      /** New host name, 1–80 characters after trimming. */
      hostName: string }
  /** Expose Lair over local Tailscale HTTPS (default 443) with tailscale serve --bg --https=<port> http://127.0.0.1:<listen port> when on is true. Close with tailscale serve --https=<port> --set-path=/ off when false. Only devices on the same tailnet can connect. Stop with phase conflict if another target uses the port. If approval is required, open the page locally (approvalOpened) and omit its URL. Never disable entries the app did not open (owned false). On success, add or remove the saved remote address. Always require a user confirmation card. */
  | { kind: 'remote-tailscale-serve';
      /** Open if true or close if false. */
      on: boolean;
      /** Local Tailscale HTTPS port, an integer from 1 to 65535. Omit for the saved value (default 443). */
      servePort?: number }
  /** Read local Tailscale state (phase, address, servePort, owned, httpsAllowed and needsHuman) without changes or login and approval URLs. */
  | { kind: 'remote-tailscale-state' }
  /** Start local Tailscale or login with plain tailscale up. Open login in the local browser for a person to complete. Return result, loginOpened and needsHuman without the URL. Always require a user confirmation card. */
  | { kind: 'remote-tailscale-up' }
  /** Read local SSH server state (on, off, missing or unknown), listening at 127.0.0.1:22, platform and Windows firewall reachability (firewall and blockedProfiles). firewall is ok, blocked or unknown only when listening on Windows, otherwise null. If blocked, current profiles prevent other devices reaching port 22. Use remote-ssh-allow-network or switch Windows to a private network. Exclude connection links, keys and passwords. */
  | { kind: 'remote-ssh-status' }
  /** Start enabling the local SSH server. macOS opens Remote Login in Sharing settings (opened-settings) for manual activation. Windows and Linux install and start the server after human approval via UAC or authentication. Verify with remote-ssh-status. Always require a user confirmation card. */
  | { kind: 'remote-ssh-enable' }
  /** When Windows blocks SSH port 22 on the current network, request admin approval to extend OpenSSH-Server-In-TCP to that profile only. Take no arguments, preserve other profiles and never set Any. Return only done, cancelled, unavailable (including other OSes) or failed. Verify with remote-ssh-status. Always require a user confirmation card. */
  | { kind: 'remote-ssh-allow-network' }
  /** List device keys Lair added to local authorized_keys (ID, name and key type). Exclude manually added keys, public key contents and private keys. */
  | { kind: 'remote-ssh-keys';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Read the app's one-line publicKey for outgoing SSH connections. Return null if absent without creating it. Exclude the private key. */
  | { kind: 'remote-ssh-public-key' }
  /** Create the app's outgoing SSH key only if missing. Return one-line publicKey and whether it was created this time (created). Exclude private keys and paths. Always require a user confirmation card. */
  | { kind: 'remote-ssh-key-create' }
  /** Read remote access status, host name, addresses, transport, notifications, sleep prevention, screen sharing, permissions, last connection and device count. Exclude pairing codes, passwords and device identities. */
  | { kind: 'remote-status' }
  /** Run the settings connectivity check once. Read Tailscale routing and check each saved address for a response. Takes a few seconds and changes nothing. */
  | { kind: 'remote-check' }
  /** Toggle phone notifications (pushEnabled) and sleep prevention (preventSleep). Update only supplied fields. Other computers and phones may change only pushEnabled. */
  | { kind: 'remote-host-options';
      /** Enable all phone notifications. Omit to keep the current setting. */
      pushEnabled?: boolean;
      /** Prevent sleep on this computer while remote access is enabled. Omit to keep the current setting. */
      preventSleep?: boolean }
  /** Revoke all registered remote devices and disconnect immediately. A person must register them again before reuse. Always require a user confirmation card. */
  | { kind: 'remote-device-revoke-all' }
  /** Remove one saved remote host from this computer. Reject the currently connected host. Always require a user confirmation card. */
  | { kind: 'remote-host-forget';
      /** computer from history.list-computers, excluding local. */
      hostId: string }
  /** Open macOS System Settings for a person to grant remote screen permissions. Other operating systems have no pane to open and return opened false. */
  | { kind: 'remote-open-permission-settings';
      /** screen selects Screen Recording and input selects Accessibility for remote control. */
      which: 'screen' | 'input' }
  /** Read all model states and optionally include a specific model as requestedModel. */
  | { kind: 'dictation-model-status'; model?: SpeechModelId }
  /** Download actions default to the selected model and return its updated status. */
  | { kind: 'dictation-model-download'; model?: SpeechModelId }
  | { kind: 'dictation-model-delete'; model?: SpeechModelId }
  | { kind: 'dictation-model-cancel'; model?: SpeechModelId }
  | { kind: 'dictation-model-select'; model: SpeechModelId }
  | { kind: 'dictation-model-test'; model: SpeechModelId; file: string }
  | { kind: 'dictation-settings'; tidy?: boolean; words?: SpeechWord[] }
  /** Authorize an incoming device with one public key line starting with ssh-ed25519. Never send a private key. This grants SSH tunneling only to Lair's external listening port, excluding shell, commands and other ports. The device can then register with a pairing code. Always require a user confirmation card. */
  | { kind: 'remote-ssh-key-add';
      /** One public key line (ssh-ed25519 AAAA...). Never supply a private key. */
      publicKey: string;
      /** Device name. */
      deviceName: string }
  /** Remove one device key Lair added using its id from remote-ssh-keys. The device can no longer open SSH tunnels. Always require a user confirmation card. */
  | { kind: 'remote-ssh-key-remove';
      /** id from remote-ssh-keys. */
      id: string }
  /** Connect to a registered SSH host and open a new window for it without restarting or disturbing existing windows. Use app.remote-ssh-register for new links. Return only started, not-found, not-ssh, busy or unavailable. Always require a user confirmation card. */
  | { kind: 'remote-ssh-connect';
      /** Registered hostId with SSH connection details. */
      hostId: string }
  /** Read local Cloudflare tunnel status (cloudflared executable and version, mode, login, tunnel ID and name, public URL, runtime state, connection count and public reachability). Exclude tokens, login URLs, certificates and credential files. */
  | { kind: 'remote-cloudflare-status' }
  /** Download the app's pinned cloudflared version as an app-managed copy unless a usable binary already exists. Use the download only after a full hash match. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-install' }
  /** Start Cloudflare login and return immediately (status.loginRunning). cloudflared opens the browser for manual domain selection and approval. Check loggedIn via remote-cloudflare-status for completion. Skip if already logged in. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-login' }
  /** Create a tunnel for the signed-in account and map its address (subdomain.domain) via DNS. Stop without overwriting on a duplicate tunnel name (name-taken) or an address pointing elsewhere (dns-conflict). Run with remote-cloudflare-start after creation. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-create';
      /** Subdomain label for the new address (1–63 lowercase letters, digits or hyphens). */
      subdomain: string;
      /** Domain name used only when login could not determine the domain (status.zone is null). */
      domain?: string }
  /** Start the created or token-based tunnel and enable it on subsequent app launches. Requires remote access and cloudflare transport, otherwise returns door-off. Check status.run for connectivity. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-start' }
  /** Stop the tunnel and disable startup on the next app launch. Keep the tunnel and address. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-stop' }
  /** Remove an app-created tunnel. Stop it, delete only the DNS record created by the app if name and target still match, delete the tunnel (delete-busy if connections remain), then clear local credentials and settings. Token mode clears only the local token. Cloudflare account permissions remain intact. Always require a user confirmation card. */
  | { kind: 'remote-cloudflare-delete';
      /** status.tunnel.id from remote-cloudflare-status. Return target-changed without deleting if it differs from the current tunnel. */
      tunnelId: string }
  /** Read this device's theme (brightness preference, effective brightness and style). Use screen theme commands to change it. */
  | { kind: 'ui-theme' }
  /** Stage a file locally for 10 minutes and return assetId without changing the theme. Extensions determine type. Backgrounds accept PNG or JPEG up to 20 MiB, excluding WebP and GIF. Icons accept one SVG or JSON mapping names to SVG text up to 2 MiB. Fonts accept TTF, OTF or WOFF2 up to 32 MiB. Icon and font copyright or license notices accept TXT or MD up to 64 KiB. Animated scenes accept one HTML file and companions listed in files (up to 32 files and 32 MiB total). Pass assetId to screen.theme-scene. Invalid companion paths or types return bad-scene and excess size returns too-large with limit scene. Window videos accept MP4 (H.264) or WebM up to 64 MiB. Pass assetId to screen.theme-background with scope window and media video. The result includes name. Invalid videos return not-video and oversized ones return too-large with limit video-file. Require regular files without symlinks inside the requesting chat's working directory. Errors include bad-request, not-found, outside-folder, not-image, too-large and bad-font. WOFF, TTC and EOT return bad-font and other unsupported extensions return not-image. For too-large, limit is font-file for fonts over 32 MiB or staging when temporary storage is full. Pass image IDs to screen.theme-background as assetId, icon and notice IDs to screen.theme-icons as assetId and noticeAssetId, and font and notice IDs to screen.theme-set as file and notice in the font value. Mismatched types return bad-request. Validate icon contents on insertion. Assets disappear after one use. Stage again after asset-expired. */
  | { kind: 'theme-asset-stage';
      /** Absolute local path to an image, icon (SVG or JSON) or notice (TXT or MD) inside the requesting chat's working directory. Reject symlinks. */
      path: string;
      /** HTML scenes only. List companion paths relative to the HTML file's directory. */
      files?: string[] }
  /** Save a customized theme as a .lairtheme file and return the written path. Preserve existing files. */
  | { kind: 'theme-export-file';
      /** Theme ID from screen.theme-read. */
      themeId: string;
      /** Absolute path inside the working or output folder. Omit to use the theme name in the output folder. */
      path?: string }
  /** Inspect a theme file in this chat's working directory and return a sample, license and packageId without image data. */
  | { kind: 'theme-import-file-inspect';
      /** Absolute path to a regular theme file in this chat's working directory. */
      path: string }
  /** After approval, add the previewed theme as a new entry. Keep the current theme. */
  | { kind: 'theme-import-file';
      /** Package ID from theme-import-file-inspect. */
      packageId: string;
      /** Imported theme name. Defaults to the package name. */
      name?: string }
  /** Read window close behavior (quit exits, background keeps the app in the notification area). supported is false on unsupported systems. */
  | { kind: 'close-behavior' }
  /** Change window close behavior. supported is false on unsupported systems. background fails if the notification area icon cannot be created. */
  | { kind: 'set-close-behavior';
      /** quit exits the app on window close and background keeps it in the notification area. */
      mode: 'quit' | 'background' }
  /** Read capture board screenshot and video recording (record) shortcut settings, including enabled state, key combination and registration. */
  | { kind: 'capture-shortcut-get' }
  /** Toggle or change capture board screenshot and recording shortcuts. Settings persist even if registration fails, with registered false and the reason in problem. The result includes recording shortcut status (record). */
  | { kind: 'capture-shortcut-set';
      /** Whether to enable the shortcut. */
      enabled: boolean;
      /** Key combination such as CommandOrControl+Shift+B. Read defaultAccelerator for the default. */
      accelerator: string;
      /** Video recording shortcut. Omit to preserve current settings. */
      record?: {
        /** Whether to enable the recording shortcut. */
        enabled: boolean;
        /** Recording key combination. Read record.defaultAccelerator for the default. */
        accelerator: string } }
  /** Read local displays, global DIP coordinates, OS reserved strips (taskbar, Dock and menu bar), screen recording permission, system picker availability and active recording details. To record or capture only the preview (browser) on the right, pass previews[].target unchanged to board-record or board-capture-screen. Map regions such as the lower right taskbar to a reserved strip or nearby coordinates for an area target. Use board-list-windows for windows. */
  | { kind: 'capture-state' }
  /** List capturable and recordable windows by id and name without thumbnails. On systems such as Wayland that use a system picker, picker is system and a person selects the window. */
  | { kind: 'board-list-windows';
      /** Set true to include Lair windows for recording. Omit for the screenshot list. */
      forRecord?: boolean;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Capture a local display, window or area (target) as an image card on boardId. For only the preview on the right, use previews[].target from app.capture-state. Reject without screen recording permission. A person grants permission in System Settings, accessible via app.board-open-capture-permission. */
  | { kind: 'board-capture-screen';
      /** Destination image board ID from boards-list. */
      boardId: string;
      /** Use display, window or area. For regions such as the taskbar, use area with a reserved strip from capture-state or a nearby rect. */
      target: CaptureAiTarget }
  /** Start silent recording of a local display, window or area (target) for up to 10 minutes and return once started. Stop with board-record-stop to save a video card on boardId. For only the preview on the right, use previews[].target from app.capture-state: a window or display target also records the chat, so do not use them or a shell screencapture for this. Other windows on top of the preview are recorded too. Always require a user confirmation card and reject without screen recording permission. */
  | { kind: 'board-record';
      /** Destination video board ID from boards-list. */
      boardId: string;
      /** Use display, window or area. For regions such as the taskbar, use area with a reserved strip from capture-state or a nearby rect. */
      target: CaptureAiTarget }
  /** Stop recording and save a video card (use app.board-record-cancel to discard). Return cardId and durationMs on success or retryNeeded on save failure. Reject absent recordings or those under one second. */
  | { kind: 'board-record-stop' }
  /** Retry saving the pending video without recording again. Return retryNeeded on further failure and reject if no recording is pending. */
  | { kind: 'board-record-retry' }
  /** Cancel recording and discard the video without creating a card. Reject if recording is inactive or saving is underway. */
  | { kind: 'board-record-cancel' }
  /** Open macOS Screen Recording settings for manual approval. Other operating systems have no pane to open and return opened false. */
  | { kind: 'board-open-capture-permission' }
  /** Save one browser capture as a new local image at destination without a dialog. Reject existing files. Return path, size and sha256. */
  | { kind: 'save-capture';
      /** Target chat ID. */
      sessionId?: string;
      /** ID of the turn containing the capture. */
      turnId: string;
      /** captureId from the turn's browser evidence list. */
      captureId: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Copy one browser capture to the local clipboard as an image. Reject unreadable captures. */
  | { kind: 'copy-capture';
      /** Target chat ID. */
      sessionId?: string;
      /** ID of the turn containing the capture. */
      turnId: string;
      /** captureId from the turn's browser evidence list. */
      captureId: string }
  /** Save a copy of a chat file such as an attachment or output at the local destination without a dialog. Reject existing files. Return path, size and sha256. */
  | { kind: 'save-file-copy';
      /** File to save, matching target in file preview and download results. */
      target: FileTarget;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Save a copy of an earlier output revision at the local destination without a dialog. Reject the current working file itself and existing destinations. */
  | { kind: 'save-version-copy';
      /** Project folder containing revision history. */
      folder: string;
      /** File path inside that folder. */
      path: string;
      /** Revision ID to save. */
      versionId: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Export one chat as Markdown at the local destination without a dialog. Reject existing files. */
  | { kind: 'export-session';
      /** Target chat ID. */
      sessionId?: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Export one note as Markdown at the local destination without a dialog. Reject existing files. */
  | { kind: 'note-export';
      /** Note ID to export from notes-list. */
      id: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Export one delegation result as Markdown at the local destination without a dialog. Reject existing files. */
  | { kind: 'delegation-export';
      /** Target chat ID. */
      sessionId?: string;
      /** Delegation ID to export from list-delegations. */
      delegationId: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Save app diagnostics as Markdown at the local destination without a dialog. Reject existing files. */
  | { kind: 'save-diagnostics';
      /** Diagnostics ID from build-diagnostics. Omit to generate a new report with default sections. */
      id?: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Add a local PNG (up to 40 MiB) to boardId as an image card using a path instead of a picker. Return cardId. */
  | { kind: 'board-add-image';
      /** Destination image board ID from boards-list. */
      boardId: string;
      /** Absolute local image path. Accept only regular PNG files without symlinks. */
      path: string }
  /** Attach a tab screenshot to the chat. */
  | { kind: 'browser-attach-image';
      tabId: string;
      sessionId?: string }
  /** Attach a copy of the tab to the chat. */
  | { kind: 'browser-attach-tab';
      tabId: string;
      sessionId?: string }
  /** Check the status of attached tab copies. */
  | { kind: 'browser-attach-check';
      /** Tab copy attachment IDs to check. */
      attachmentIds: string[];
      sessionId?: string }
  /** Proceed past a certificate warning. */
  | { kind: 'browser-continue-certificate';
      tabId: string }
  /** Configure tab sharing with the chat. */
  | { kind: 'browser-share';
      tabId: string;
      /** Set true to start sharing or false to stop. */
      on: boolean;
      sessionId?: string }
  /** Take over a tab or hand it back. */
  | { kind: 'browser-takeover';
      tabId: string;
      /** Set true for human takeover or false to return control to the agent. */
      on: boolean }
  /** Allow blocked navigation. */
  | { kind: 'browser-allow-blocked';
      tabId: string;
      id: number;
      scope: 'once' | 'project' }
  /** Respond to a site permission request. */
  | { kind: 'browser-permission-answer';
      tabId: string;
      id: string;
      answer: 'once' | 'allow' | 'block' | 'dismiss' }
  /** Respond to a prompt to save a login. */
  | { kind: 'browser-login-answer';
      tabId: string;
      offerId: string;
      answer: 'save' | 'skip' | 'never' }
  /** Read login status for an open tab. */
  | { kind: 'browser-login-states'; offset?: number }
  /** List logins and whether passwords and codes exist. Use section to read profiles (profiles) or excluded origins (never). Follow nextOffset to continue. */
  | { kind: 'browser-vault-list';
      /** Defaults to this chat's project, using the same vault as the user interface. */
      projectKey?: string;
      section?: 'items' | 'profiles' | 'never';
      offset?: number }
  /** Delete a saved login. */
  | { kind: 'browser-vault-delete';
      projectKey: string;
      ids: string[] }
  /** Register a two-factor authentication code. */
  | { kind: 'browser-vault-code';
      projectKey: string;
      source: 'text' | 'tab' | 'file';
      /** Absolute path to the QR code image. */
      path?: string;
      /** Manually supplied base32 seed or otpauth URL. */
      text?: string;
      tabId?: string;
      itemId?: string;
      username?: string;
      origin?: string }
  /** Delete a saved two-factor authentication code. */
  | { kind: 'browser-vault-code-remove';
      projectKey: string;
      id: string }
  /** Read raw profile address and contact details. */
  | { kind: 'browser-profile-get';
      projectKey: string;
      id: string }
  /** Save an autofill profile. */
  | { kind: 'browser-profile-save';
      projectKey: string;
      label: string;
      values: Record<string, string>;
      id?: string;
      /** Revision shown in the list when updating an existing profile. */
      rev?: number }
  /** Delete an autofill profile. */
  | { kind: 'browser-profile-remove';
      projectKey: string;
      ids: string[] }
  /** Preview fields the profile can fill. */
  | { kind: 'browser-profile-fill-preview';
      tabId: string;
      profileId: string }
  /** Fill selected fields from the profile. */
  | { kind: 'browser-profile-fill';
      tabId: string;
      planId: string;
      section: number;
      /** Indices of selected fields in the preview section. */
      on: number[] }
  /** Find browser profiles to import. */
  | { kind: 'browser-import-sources';
      /** Defaults to this chat's project, using the same vault as the user interface. */
      projectKey?: string;
      offset?: number }
  /** Select the import file path. */
  | { kind: 'browser-import-pick';
      /** Defaults to this chat's project, using the same vault as the user interface. */
      projectKey?: string;
      /** Absolute path to the CSV or ZIP file to import. */
      path: string }
  /** Import logins and cookies. */
  | { kind: 'browser-import-start';
      /** Defaults to this chat's project, using the same vault as the user interface. */
      projectKey?: string;
      source: 'browser' | 'file';
      browserId?: string;
      profileId?: string;
      token?: string;
      passwords: boolean;
      cookies: boolean;
      conflict: 'skip' | 'overwrite';
      /** Primary password for opening the Firefox profile. */
      primaryPassword?: string }
  /** Delete the selected import file. */
  | { kind: 'browser-import-delete-file';
      /** File name shown in the selection result. */
      fileName: string;
      token: string }
  /** Save a linked account API key. */
  | { kind: 'provider-key-set';
      accountId: string;
      /** API key to store for the linked account. */
      key: string }
  /** Save an MCP secret. */
  | { kind: 'mcp-secret-set';
      key: string;
      /** Secret to store in the specified MCP slot. */
      value: string }
  /** Register a computer using Tailscale identity, a pairing code or a connection password. Specify reverse to invite it to this computer too. */
  | { kind: 'remote-connect'; reverse?: boolean; accessId?: string; accessSecret?: string;
      address: string;
      deviceName: string;
      /** Registration code issued by the host. */
      code?: string;
      password?: string;
      expectedHostId?: string }
  /** Register a computer using an SSH link or a connection candidate and registration code from manual. */
  | { kind: 'remote-ssh-register';
      /** SSH connection link containing a registration code. */
      link?: string;
      manual?: { user: string; host: string; port: number };
      code?: string;
      deviceName: string;
      /** Remote OS account password requested on first connection. */
      password?: string;
      hostKeyConfirmed?: string }
  /** Save a Cloudflare tunnel token. */
  | { kind: 'remote-cloudflare-save-token';
      hostname: string;
      /** Cloudflare tunnel token to save. */
      token: string }
  /** Irreversibly delete one linked account's API key from local secure storage without reading or setting it. Always require a user confirmation card. */
  | { kind: 'provider-key-clear';
      /** Linked account ID whose key to delete. */
      accountId: string }
  /** Irreversibly delete one MCP secret from local secure storage without reading or setting it. Always require a user confirmation card. */
  | { kind: 'mcp-secret-clear';
      /** Name of the MCP secret to delete. */
      key: string }
  /** Make this app the OS default handler for lair:// links. This can replace another app's handler, so always require a user confirmation card. Return current handler status. */
  | { kind: 'link-handler-set' }
  /** Disable all remote access, disconnecting every device while retaining registrations. Always require a user confirmation card, including when reenabling with app.remote-enable. */
  | { kind: 'remote-disable' }
  /** Enable remote access so registered devices can reconnect. Keep registrations and omit pairing codes and passwords from results. Always require a user confirmation card. */
  | { kind: 'remote-enable' }
  /** Print one tab directly to the default printer without a dialog. Always require a user confirmation card because printing uses paper. Accept only AI tabs opened by this chat or tabs shared with it. */
  | { kind: 'browser-print';
      /** Tab ID to print from browser_list. */
      tabId: string }
  /** Save one browser tab's page as a new PDF at the local destination without a dialog. Accept only AI tabs opened by this chat or tabs shared with it. Reject existing files. */
  | { kind: 'browser-pdf';
      /** Tab ID to save from browser_list. */
      tabId: string;
      /** Absolute local path for the new file. Require an existing parent directory and an unused name. */
      destination: string }
  /** Create a full chat history backup in the local destination folder without a picker and return verification results. Schedule restoration with app.records-restore. */
  | { kind: 'records-backup';
      /** Absolute path to an existing local folder for the backup. */
      destination: string }
  /** Preview counts of chats to import, chats to skip and attachments by reading the production Lair chat folder without a picker or changes. */
  | { kind: 'records-import-inspect';
      /** Absolute local path to the production Lair chat folder. */
      folder: string;
      /** Absolute local path to the folder containing attachment files. Only needed when locating attachments. */
      uploads?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number;
      /** Previous inspection resultId for reading another page from the stored result. */
      resultId?: string }
  /** Continue reading failures from the last records-import without repeating the import. Reject after an app restart or another import. */
  | { kind: 'records-result';
      /** resultId from records-import. */
      resultId: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Inspect a backup folder without changes to preview restoration (backup time, chat count, size, missing attachments and current chat count). Schedule restoration with app.records-restore. */
  | { kind: 'records-restore-inspect';
      /** Absolute local path to the backup folder. */
      path: string;
      /** Use files for backed-up files or tables for row counts per table. Omit for a summary. */
      section?: 'files' | 'tables';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number;
      /** Previous inspection resultId for reading another page from the stored result. */
      resultId?: string }
  /** Import production Lair chats as new chats using a path instead of picker and confirmation dialogs. Read the source without changes. Always require a user confirmation card and call records-import-inspect on the same folder first. */
  | { kind: 'records-import';
      /** Absolute local path to the production Lair chat folder. */
      folder: string;
      /** Absolute local path to the folder containing attachment files. Only needed when locating attachments. */
      uploads?: string }
  /** Build and read app diagnostics (app, engines, storage, failures, settings and logs). The first call returns page one and an id. Supply only id and offset for later pages. */
  | { kind: 'build-diagnostics';
      /** Sections to include (app, engines, storage, failures, errors, settings, workspace and log). Defaults to the settings UI selection excluding workspace. */
      sections?: Array<'app' | 'engines' | 'storage' | 'failures' | 'errors' | 'settings' | 'workspace' | 'log'>;
      /** Diagnostics id from the first call. Reuse the report and ignore sections. */
      id?: string;
      /** UTF-16 character offset. Pass nextOffset from the result. */
      offset?: number }
  /** Check whether local secure storage supports linked account API keys. Return available and reason without key values or a list of stored keys. */
  | { kind: 'provider-key-status' }
  /** Check whether local secure storage supports MCP connection secrets. Return available and reason without secret values. */
  | { kind: 'mcp-secret-status' }
  /** Read preview browser storage mode (project for separate storage per project, shared for all projects). Supply mode to switch. */
  | { kind: 'browser-storage-mode'; mode?: 'project' | 'shared' }
  /** List old record folders left in the data directory after restoration. Query only when needed because sizes are scanned. Pass nextOffset as offset to continue. */
  | { kind: 'list-restore-leftovers';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Irreversibly delete one old record folder left after restoration. */
  | { kind: 'remove-restore-leftover';
      /** name from list-restore-leftovers. */
      name: string };

// tsc requires the channel table and union to match exactly.
type AppSettingChannelOfAction = `lair:${AppSettingAppAction['kind']}`;
export type AppSettingActionMissing = Exclude<keyof typeof APP_SETTING_CHANNELS, AppSettingChannelOfAction>;
export type AppSettingActionExtra = Exclude<AppSettingChannelOfAction, keyof typeof APP_SETTING_CHANNELS>;
export type AppSettingActionChecked = [AppSettingActionMissing, AppSettingActionExtra] extends [never, never] ? true : { missing: AppSettingActionMissing; extra: AppSettingActionExtra };
type AppSettingActionMustBeTrue<T extends true> = T;
export type AppSettingActionAssert = AppSettingActionMustBeTrue<AppSettingActionChecked>;

/** App action inputs masked in approval cards and effect logs. */
export const SECRET_APP_ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'request.account-login': ['code'],
  'request.engine-login': ['code'],
  'request.mcp-login-finish': ['url'],
  'app.remote-update-address': ['code', 'password'],
  'app.remote-reregister': ['code', 'password'],
  'app.browser-import-cancel': ['token'],
  'request.secret-store': ['value'],
  'app.provider-key-set': ['key'],
  'app.mcp-secret-set': ['value'],
  'app.remote-nearby': ['locator'],
  'app.remote-connect': ['code', 'password', 'accessId', 'accessSecret'],
  'app.remote-ssh-register': ['link', 'code', 'password'],
  'app.remote-cloudflare-save-token': ['token'],
  'app.browser-vault-code': ['text'],
  'app.browser-import-start': ['primaryPassword', 'token'],
  'app.browser-import-delete-file': ['token'],
};
