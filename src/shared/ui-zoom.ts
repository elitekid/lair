/** Chrome-compatible app zoom steps used by the main process. */
export const UI_ZOOM_STEPS: readonly number[] = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/** Read, set and observe zoom via window.lair.uiZoom (1 = 100%). */
export type UiZoomBridge = {
  get(): Promise<number>;
  set(factor: number): void;
  onChange(listener: (factor: number) => void): () => void;
};
