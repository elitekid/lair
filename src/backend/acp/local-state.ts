import type { LocalProviderView } from '../../shared/contracts';
let views: LocalProviderView[] = [];
export function setLocalProviderViews(value: LocalProviderView[]): void { views = structuredClone(value); }
export function getLocalProviderViews(): LocalProviderView[] { return structuredClone(views); }
