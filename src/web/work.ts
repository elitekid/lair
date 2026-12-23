/** The web workspace bundle reuses the renderer app. */
import '../renderer/app';
import { wireWebSessionHistory } from './session-history';

// Wire conversation navigation to browser history here because it needs the renderer's history state in this bundle.
wireWebSessionHistory();
