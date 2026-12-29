/**
 * MusicClock — Horloge musicale interpolée et indépendante du framerate.
 *
 * Problème résolu : l'API YouTube IFrame ne met à jour getCurrentTime() que par
 * paliers (~150–250 ms). Cette horloge ancre le temps sur le média réel et
 * interpole linéairement avec performance.now() entre deux paliers, tout en :
 *  - détectant automatiquement les seeks (avant ou arrière),
 *  - figeant immédiatement la progression en pause / buffering / onglet masqué,
 *  - recalibrant proprement l'offset à la reprise sans aucun saut visuel,
 *  - acceptant un fournisseur d'horloge injectable pour les tests déterministes.
 */
export class MusicClock {
  /**
   * @param {Object} [options]
   * @param {() => number} [options.nowFn] Horloge monotone en ms (par défaut performance.now)
   * @param {() => number} [options.mediaTimeFn] Temps média en secondes (ex. yt.getCurrentTime)
   * @param {number} [options.maxDriftSeconds] Écart max avant recalage brusque (seek)
   * @param {number} [options.phaseOffsetSeconds] Décalage de phase en secondes (+ retarder / - avancer)
   */
  constructor({
    nowFn = () => performance.now(),
    mediaTimeFn = () => 0,
    maxDriftSeconds = 0.22,
    phaseOffsetSeconds = 0,
    seekThresholdSeconds = 0.65,
  } = {}) {
    this.nowFn = nowFn;
    this.mediaTimeFn = mediaTimeFn;
    this.maxDriftSeconds = maxDriftSeconds;
    this.seekThresholdSeconds = seekThresholdSeconds;
    this.phaseOffsetSeconds = phaseOffsetSeconds;
    this.hardwareLatencySeconds = 0;

    this.state = 'idle'; // 'idle' | 'playing' | 'paused' | 'buffering' | 'ended'
    this.anchorMediaTime = 0;
    this.anchorPerfMs = 0;
    this.lastRawMediaTime = 0;
    this.currentTime = 0;
    this.lastUpdatePerfMs = 0;
    this.playbackRate = 1;
    this.driftRate = 1; // Correction de dérive PLL bornée [0.97..1.03]
    this.duration = 0;
  }

  /** @param {number} seconds */
  setPhaseOffset(seconds) {
    const val = Number(seconds);
    this.phaseOffsetSeconds = Number.isFinite(val) ? Math.max(-1, Math.min(1, val)) : 0;
  }

  /**
   * Compense la latence matérielle (outputLatency + baseLatency AudioContext).
   * @param {number} seconds
   */
  setHardwareLatency(seconds) {
    const val = Number(seconds);
    this.hardwareLatencySeconds = Number.isFinite(val) ? Math.max(0, Math.min(0.4, val)) : 0;
  }

  /** @param {number} seconds */
  setDuration(seconds) {
    const val = Number(seconds);
    this.duration = Number.isFinite(val) && val > 0 ? val : 0;
  }

  /** @param {() => number} fn */
  setMediaTimeProvider(fn) {
    this.mediaTimeFn = fn;
  }

  /** Démarre ou redémarre l'horloge sur un temps média précis. */
  start(initialMediaTime = null) {
    const perf = this.nowFn();
    const observed = this._readRawMedia();
    const raw = initialMediaTime === null ? observed : Math.max(0, Number(initialMediaTime) || 0);
    this.anchorMediaTime = raw;
    this.lastRawMediaTime = observed;
    this.anchorPerfMs = perf;
    this.lastUpdatePerfMs = perf;
    this.currentTime = raw;
    this.driftRate = 1;
    this.state = 'playing';
    return this.getMusicalTime();
  }

  /** Met en pause et fige le temps musical courant. */
  pause(mediaTime = null) {
    if (this.state === 'idle' || this.state === 'ended') return;
    if (this.state === 'playing') {
      const predicted = this._predictTime(this.nowFn());
      if (mediaTime !== null && Number.isFinite(mediaTime) && mediaTime >= 0) {
        const observed = Math.max(0, mediaTime);
        // YouTube may deliver PAUSED before getCurrentTime() advances to its
        // final media sample. Ignore a small stale regression, but preserve a
        // large backward seek reported immediately before pausing.
        const staleRegression = predicted - observed;
        this.currentTime = staleRegression > 0 && staleRegression < this.seekThresholdSeconds
          ? predicted
          : observed;
        this.lastRawMediaTime = observed;
      } else {
        this.currentTime = predicted;
      }
    } else if (mediaTime !== null && Number.isFinite(mediaTime) && mediaTime >= 0) {
      this.currentTime = Math.max(0, mediaTime);
      this.lastRawMediaTime = this.currentTime;
    }
    this.anchorMediaTime = this.currentTime;
    this.anchorPerfMs = this.nowFn();
    this.driftRate = 1;
    this.state = 'paused';
  }

  /** Fige l'horloge pendant un buffering sans perdre l'état de jeu. */
  buffer() {
    if (this.state !== 'playing') return;
    this.currentTime = this._predictTime(this.nowFn());
    this.anchorMediaTime = this.currentTime;
    this.anchorPerfMs = this.nowFn();
    this.driftRate = 1;
    this.state = 'buffering';
  }

  /** Reprend la lecture à partir du temps média réel. */
  resume(mediaTime = null) {
    const perf = this.nowFn();
    const observed = this._readRawMedia();
    const raw = mediaTime === null ? observed : Math.max(0, Number(mediaTime) || 0);
    const next = Number.isFinite(raw) ? raw : this.currentTime;
    this.anchorMediaTime = next;
    this.lastRawMediaTime = observed;
    this.anchorPerfMs = perf;
    this.lastUpdatePerfMs = perf;
    this.currentTime = next;
    this.driftRate = 1;
    this.state = 'playing';
    return this.getMusicalTime();
  }

  /** Arrête et marque la fin. */
  end() {
    this.state = 'ended';
    this.anchorMediaTime = this.currentTime;
    this.anchorPerfMs = this.nowFn();
    this.driftRate = 1;
  }

  /** Réinitialisation complète avant une nouvelle partie. */
  reset() {
    this.state = 'idle';
    this.anchorMediaTime = 0;
    this.anchorPerfMs = this.nowFn();
    this.lastUpdatePerfMs = this.anchorPerfMs;
    this.lastRawMediaTime = 0;
    this.currentTime = 0;
    this.driftRate = 1;
  }

  /**
   * Met à jour l'horloge à chaque frame.
   * @returns {{ rawTime: number, musicalTime: number, seeked: boolean, seekDelta: number, drifted: boolean }}
   */
  tick() {
    const perf = this.nowFn();
    if (this.state !== 'playing') {
      return {
        rawTime: this.currentTime,
        musicalTime: this.getMusicalTime(),
        seeked: false,
        seekDelta: 0,
        drifted: false,
      };
    }

    const predicted = this._predictTime(perf);
    const rawMedia = this._readRawMedia();
    const rawChanged = Math.abs(rawMedia - this.lastRawMediaTime) > 0.0005;
    const deltaFromPredicted = rawMedia - predicted;
    let seeked = false;
    let seekDelta = 0;
    let drifted = false;

    if (rawChanged) {
      // Un vrai saut (seek) : grand écart entre la prédiction continue et la nouvelle mesure média
      if (Math.abs(deltaFromPredicted) >= this.seekThresholdSeconds) {
        seeked = true;
        seekDelta = deltaFromPredicted;
        this.anchorMediaTime = rawMedia;
        this.anchorPerfMs = perf;
        this.currentTime = rawMedia;
        this.driftRate = 1;
      } else if (Math.abs(deltaFromPredicted) >= this.maxDriftSeconds) {
        // Correction directe si la dérive est moyenne (micro-stall ou gigue réseau)
        drifted = true;
        this.anchorMediaTime = rawMedia;
        this.anchorPerfMs = perf;
        this.currentTime = rawMedia;
        this.driftRate = 1;
      } else {
        // PLL doux (phase + vitesse légèrement modulée) : élimine l'effet élastique sur YouTube
        const blended = predicted + deltaFromPredicted * 0.18;
        const rateAdjust = Math.max(-0.025, Math.min(0.025, deltaFromPredicted * 0.25));
        this.driftRate = 1 + rateAdjust;
        this.anchorMediaTime = blended;
        this.anchorPerfMs = perf;
        this.currentTime = blended;
      }
      this.lastRawMediaTime = rawMedia;
    } else {
      // Entre deux paliers YouTube : interpolation monotone fluide
      // Ne pas plafonner l'interpolation après 600 ms : YouTube peut publier
      // getCurrentTime() par paliers plus espacés sur mobile / onglet ralenti.
      // Les vrais buffers sont gelés explicitement via buffer(); ici on garde
      // une horloge monotone jusqu'à la prochaine mesure média.
      this.currentTime = Math.max(this.currentTime, predicted);
    }

    if (this.duration > 0 && this.currentTime > this.duration) {
      this.currentTime = this.duration;
    }

    this.lastUpdatePerfMs = perf;
    return {
      rawTime: this.currentTime,
      musicalTime: this.getMusicalTime(),
      seeked,
      seekDelta,
      drifted,
    };
  }

  /** Temps brut estimé du média (en secondes). */
  getRawTime() {
    if (this.state === 'playing') {
      const perf = this.nowFn();
      // Même règle que tick() : continuer l'interpolation entre deux mesures,
      // sans plafond arbitraire qui fige le gameplay après 600 ms.
      return Math.max(0, this._predictTime(perf));
    }
    return Math.max(0, this.currentTime);
  }

  /**
   * Temps musical corrigé par la latence matérielle et la phase utilisateur.
   * Si phaseOffsetSeconds > 0, les tuiles arrivent légèrement plus tard (compense une latence audio).
   */
  getMusicalTime() {
    return this.getRawTime() - this.hardwareLatencySeconds - this.phaseOffsetSeconds;
  }

  _predictTime(perfMs) {
    const elapsed = Math.max(0, (perfMs - this.anchorPerfMs) / 1000);
    return Math.max(0, this.anchorMediaTime + elapsed * this.playbackRate * this.driftRate);
  }

  _readRawMedia() {
    try {
      const val = Number(this.mediaTimeFn());
      return Number.isFinite(val) && val >= 0 ? val : this.lastRawMediaTime;
    } catch {
      return this.lastRawMediaTime;
    }
  }
}
