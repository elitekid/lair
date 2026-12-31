/** Capture target, picker and recording decisions (native/processes/desktop_capture.pruv). */
export interface CaptureNative {
  capIsWayland(platform: string, session: string, waylandDisplay: string): boolean;
  capPermissionRefused(status: string): boolean;

  capAcceleratorValid(text: string): boolean;
  capAcceleratorKeys(keys: readonly string[], mac: boolean): string[];
  capDefaultAccelerator(text: string, mac: boolean): string;
  /** Flat pairs of original key and accelerator. */
  capProbeCandidates(keys: readonly string[], own: readonly string[], mac: boolean): string[];
  /** Bit 1 capture, bit 2 record. */
  capHeldOutside(captureHeld: boolean, captureKey: string, captureRegistered: string,
    recordHeld: boolean, recordKey: string, recordRegistered: string, mac: boolean): number;
  /** 0 disabled, 1 invalid, 2 duplicate of the other slot, 3 register. */
  capRegisterCheck(enabled: boolean, accelerator: string, other: string): number;
  capNotice(outside: readonly string[], taken: readonly string[], notified: readonly string[], mac: boolean): {
    changed: boolean; added: boolean; held: string[]; keys: string; outside: string; inside: string;
    openGeneral: boolean; mixed: boolean;
  };

  /** Bit 1 apply capture, bit 2 apply record, bit 4 read in full, bit 8 known version. */
  capSavedKeys(version: number, captureFlag: boolean, captureKey: string,
    recordAbsent: boolean, recordFlag: boolean, recordKey: string): number;
  capConfigJson(enabled: boolean, accelerator: string, recordEnabled: boolean, recordAccelerator: string, notified: readonly string[]): string;
  capDesktopFileInstalled(dataHome: string, home: string, dataDirs: string, file: string): boolean;
  capPathTools(pathEnv: string): Promise<{ info: boolean; events: boolean }>;

  /** -1 rejected, 0 without the thumbnail, 1 with it. */
  capShotCheck(original: Uint8Array, thumb: Uint8Array, width: number, height: number,
    maxBytes: number, maxSide: number, maxPixels: number, maxThumb: number): number;
  capRecordRegion(values: readonly number[]): ArrayLike<number>;

  capLayout(win: boolean, rows: readonly number[]): ArrayLike<number>;
  capClip(least: number, rows: readonly number[]): ArrayLike<number>;
  capAreaRegion(least: number, values: readonly number[]): ArrayLike<number>;
  capPair(sourceIds: readonly string[], displayIds: readonly string[]): ArrayLike<number>;
  capPlanRoute(wayland: boolean, kind: string, record: boolean, win: boolean, displays: number): { route: number; select: boolean };
  capCursorFlags(ids: readonly number[], cursor: number): ArrayLike<number>;
  capWorkAreaOnly(metrics: readonly string[]): boolean;
  capDisplayChanged(metrics: readonly string[], before: readonly number[], after: readonly number[]): boolean;
  /** -1 wrong shape, -2 rect/strip choice, 1 window, 2 display, 3 area strip, 4 area rect. */
  capTargetCheck(q: {
    isObject: boolean; keys: string[]; kind: string; displayLength: number; windowLength: number;
    rectState: number; rectKeys: string[]; stripAbsent: boolean; strip: string;
  }, values: readonly number[]): number;

  /** 0 cancel, 1 nothing to cancel, 2 saving. */
  capCancelCheck(mine: boolean, active: boolean, saving: boolean, retryWaiting: boolean): number;
  capRecordArea(values: readonly number[]): ArrayLike<number>;
  capBarPosition(bounds: readonly number[], region: readonly number[], area: readonly number[], width: number, height: number): ArrayLike<number>;
  capFailedBarY(y: number, areaY: number, areaHeight: number, height: number): number;
  capRecordDot(size: number): Uint8Array;
  capRegionFrame(bounds: readonly number[], region: readonly number[]): {
    show: boolean; x: number; y: number; width: number; height: number; page: string;
  };

  capWindowId(sourceId: string): string;
  /** code: 0 gone, 1 hide, 2 show, 3 unreadable. */
  capWatcherLine(line: string): { code: number; x: number; y: number; w: number; h: number };
  /** Writes into fields. 0 nothing, 1 hide, 2 show. */
  capXwinLine(line: string, fields: Float64Array): number;
  capPixelsToDip(rect: Float64Array, scale: number): ArrayLike<number>;
  capFrameRect(rect: readonly number[], displays: readonly number[]): ArrayLike<number>;
}

export const CAPTURE_NATIVE: (keyof CaptureNative)[] = [
  'capIsWayland', 'capPermissionRefused',
  'capAcceleratorValid', 'capAcceleratorKeys', 'capDefaultAccelerator', 'capProbeCandidates', 'capHeldOutside', 'capRegisterCheck', 'capNotice',
  'capSavedKeys', 'capConfigJson', 'capDesktopFileInstalled', 'capPathTools',
  'capShotCheck', 'capRecordRegion',
  'capLayout', 'capClip', 'capAreaRegion', 'capPair', 'capPlanRoute', 'capCursorFlags', 'capWorkAreaOnly', 'capDisplayChanged', 'capTargetCheck',
  'capCancelCheck', 'capRecordArea', 'capBarPosition', 'capFailedBarY', 'capRecordDot', 'capRegionFrame',
  'capWindowId', 'capWatcherLine', 'capXwinLine', 'capPixelsToDip', 'capFrameRect',
];
