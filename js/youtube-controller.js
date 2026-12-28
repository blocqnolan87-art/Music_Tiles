/**
 * YouTubeController — Contrôleur officiel YouTube IFrame Player API.
 *
 * Gère :
 *  - le chargement paresseux de l'API officielle YouTube,
 *  - les événements PLAYING, PAUSED, BUFFERING, ENDED, ERROR,
 *  - le verrouillage de la vitesse à 1x pour préserver la synchronisation,
 *  - l'extraction sûre d'un identifiant vidéo depuis une URL YouTube ou un ID brut.
 */

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Extrait un videoId YouTube valide ou retourne null. */
export function parseYouTubeVideoId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (YOUTUBE_ID_RE.test(raw)) return raw;

  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      return YOUTUBE_ID_RE.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const v = url.searchParams.get('v');
      if (v && YOUTUBE_ID_RE.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      const markerIdx = parts.findIndex((p) => ['embed', 'shorts', 'live', 'v'].includes(p));
      if (markerIdx >= 0 && parts[markerIdx + 1] && YOUTUBE_ID_RE.test(parts[markerIdx + 1])) {
        return parts[markerIdx + 1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

export class YouTubeController {
  /**
   * @param {Object} options
   * @param {string} options.containerId
   * @param {Object} options.callbacks
   */
  constructor({ containerId, callbacks = {} }) {
    this.containerId = containerId;
    this.callbacks = callbacks;
    this.player = null;
    this.ready = false;
    this.loadingPromise = null;
    this.pendingCueId = null;
  }

  ensureLoaded() {
    if (this.ready && this.player) return Promise.resolve(this.player);
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = new Promise((resolve, reject) => {
      const initPlayer = () => {
        if (this.player) {
          resolve(this.player);
          return;
        }
        try {
          this.player = new window.YT.Player(this.containerId, {
            width: '100%',
            height: '100%',
            videoId: '',
            playerVars: {
              playsinline: 1,
              rel: 0,
              controls: 1,
              fs: 0,
              iv_load_policy: 3,
              modestbranding: 1,
              origin: window.location.origin,
            },
            events: {
              onReady: () => {
                this.ready = true;
                this.ensureAudible();
                if (this.pendingCueId) {
                  this.player.cueVideoById({ videoId: this.pendingCueId });
                  this.pendingCueId = null;
                }
                this.callbacks.onReady?.();
                resolve(this.player);
              },
              onStateChange: (event) => {
                this._handleStateChange(event.data);
              },
              onPlaybackRateChange: (event) => {
                const rate = Number(event.data) || 1;
                if (Math.abs(rate - 1) > 0.001 && this.player?.setPlaybackRate) {
                  try {
                    this.player.setPlaybackRate(1);
                  } catch {
                    /* ignore */
                  }
                  this.callbacks.onRateLocked?.();
                }
              },
              onError: (event) => {
                const code = Number(event.data);
                const msg =
                  code === 101 || code === 150
                    ? 'Le propriétaire de cette vidéo bloque la lecture intégrée.'
                    : code === 100
                      ? 'Cette vidéo est introuvable ou privée.'
                      : 'Impossible de lire cette vidéo YouTube ici.';
                this.callbacks.onError?.(msg, code);
              },
            },
          });
        } catch (err) {
          this.loadingPromise = null;
          reject(err);
        }
      };

      if (window.YT && typeof window.YT.Player === 'function') {
        initPlayer();
        return;
      }

      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prevReady === 'function') prevReady();
        initPlayer();
      };

      if (!document.querySelector('script[data-yt-iframe-api]')) {
        const script = document.createElement('script');
        script.src = 'https://www.youtube.com/iframe_api';
        script.async = true;
        script.dataset.ytIframeApi = 'true';
        script.onerror = () => {
          this.loadingPromise = null;
          reject(new Error('Impossible de charger le lecteur YouTube.'));
        };
        document.head.appendChild(script);
      }
    });

    return this.loadingPromise;
  }

  _handleStateChange(state) {
    const YTState = window.YT?.PlayerState;
    if (!YTState) return;
    if (state === YTState.PLAYING) {
      this.ensureAudible();
      this.callbacks.onPlaying?.(this.getCurrentTime());
    } else if (state === YTState.PAUSED) this.callbacks.onPaused?.(this.getCurrentTime());
    else if (state === YTState.BUFFERING) this.callbacks.onBuffering?.(this.getCurrentTime());
    else if (state === YTState.ENDED) this.callbacks.onEnded?.(this.getCurrentTime());
  }

  ensureAudible() {
    try {
      if (!this.ready || !this.player) return;
      if (this.player.isMuted?.()) this.player.unMute?.();
      const vol = this.player.getVolume?.();
      if (typeof vol === 'number' && vol < 80) this.player.setVolume?.(100);
    } catch {
      /* ignore */
    }
  }

  cueVideo(videoId) {
    if (!YOUTUBE_ID_RE.test(videoId)) return;
    if (this.ready && this.player) {
      this.player.cueVideoById({ videoId });
    } else {
      this.pendingCueId = videoId;
      this.ensureLoaded().catch(() => {});
    }
  }

  loadAndPlay(videoId, startSeconds = 0) {
    if (!YOUTUBE_ID_RE.test(videoId)) return;
    if (this.ready && this.player) {
      this.ensureAudible();
      this.player.loadVideoById({ videoId, startSeconds });
    } else {
      this.pendingCueId = videoId;
    }
  }

  play() {
    try {
      this.ensureAudible();
      this.player?.playVideo?.();
    } catch {
      /* ignore */
    }
  }

  pause() {
    try {
      this.player?.pauseVideo?.();
    } catch {
      /* ignore */
    }
  }

  seekTo(seconds) {
    try {
      this.player?.seekTo?.(Math.max(0, Number(seconds) || 0), true);
    } catch {
      /* ignore */
    }
  }

  getCurrentTime() {
    try {
      return this.ready && this.player?.getCurrentTime
        ? Math.max(0, Number(this.player.getCurrentTime()) || 0)
        : 0;
    } catch {
      return 0;
    }
  }

  getDuration() {
    try {
      return this.ready && this.player?.getDuration
        ? Math.max(0, Number(this.player.getDuration()) || 0)
        : 0;
    } catch {
      return 0;
    }
  }
}
