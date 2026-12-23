// Play window background video in one video element per window as #app's first child before the scene iframe. styles/theme-areas.css controls appearance.
// theme-motion.ts controls playback timing. Manage only element creation, removal and current state here without subscriptions or timers.
// Apply html.theme-video-on only during playback to hide the first frame (#app::before). Reveal it on stop or error.

type VideoLoad = 'loading' | 'running' | 'failed';
interface Player { el: HTMLVideoElement; url: string; load: VideoLoad }
let player: Player | null = null;

const showPoster = (on: boolean): void => { document.documentElement.classList.toggle('theme-video-on', !on); };

/** Playback state for this URL. Return loading for a different URL or missing element. */
export function themeVideoLoad(url: string): VideoLoad {
  return player?.url === url ? player.load : 'loading';
}

/** Play the supplied URL. Ignore unchanged URLs so color and opacity broadcasts cannot restart playback. */
export function playThemeVideo(url: string): void {
  if (player?.url === url) return;
  stopThemeVideo();
  const host = document.getElementById('app');
  if (!host) return;
  const el = document.createElement('video');
  el.className = 'theme-video-bg';
  el.muted = true;
  el.defaultMuted = true;
  el.loop = true;
  el.playsInline = true;
  el.disablePictureInPicture = true;
  el.tabIndex = -1;
  el.setAttribute('aria-hidden', 'true');
  const made: Player = { el, url, load: 'loading' };
  player = made;
  // Accept events only for the current element to prevent late play() completion from overwriting newer state.
  const failed = (): void => {
    if (player !== made || made.load === 'failed') return;
    made.load = 'failed';
    release(el);
    showPoster(true);
  };
  el.addEventListener('playing', () => {
    if (player !== made || made.load === 'failed') return;
    made.load = 'running';
    showPoster(false);
  });
  el.addEventListener('pause', () => { if (player === made) showPoster(true); });
  el.addEventListener('error', failed);
  host.prepend(el);
  el.src = url;
  void el.play().catch(failed);
}

/** Stop and remove the element. */
export function stopThemeVideo(): void {
  if (!player) return;
  const { el } = player;
  player = null;
  release(el);
  showPoster(true);
}

/** Release decoder and file handles by pausing, removing src, calling load and then removing the element. */
function release(el: HTMLVideoElement): void {
  el.pause();
  el.removeAttribute('src');
  el.load();
  el.remove();
}
