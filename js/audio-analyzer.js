/**
 * AudioAnalyzer — Synchronisation directe sur le son :
 *  - Analyse locale haute résolution (hop 10 ms, flux logarithmique, interpolation sub-frame)
 *  - Détection conjointe BPM + phase exacte de pulsation (comb-filter)
 *  - Lecture sample-accurate via AudioBufferSourceNode (horloge matérielle AudioContext)
 *  - Calibrateur de latence matérielle (AirPods / haut-parleur) via métronome
 *  - Calibration 4 taps YouTube (BPM + phase exacte du temps fort)
 *  - Effets sonores de jeu et 3 pistes synthétiques intégrées
 */
import { hashSeed, buildChartFromAudioGroups } from './chart-generator.js';

/** Pistes originales jouables instantanément sans clé API ni fichier externe. */
export const BUILTIN_TRACKS = Object.freeze([
  {
    id: 'builtin:prelude-104',
    title: 'Prélude Nocturne',
    channel: 'Piano synthétique intégré · 104 BPM exact',
    source: 'builtin',
    bpm: 104,
    duration: 92,
    rootMidi: 57,
    scale: [0, 2, 3, 7, 9, 12],
    progression: [0, 5, 3, 4],
    wave: 'triangle',
    melody: [0, 2, 3, 5, 3, 2, 1, 2, 5, 4, 3, 2, 1, 0, -1, 2],
  },
  {
    id: 'builtin:pulse-122',
    title: 'Cadence 122',
    channel: 'Électro synthétique intégrée · 122 BPM exact',
    source: 'builtin',
    bpm: 122,
    duration: 96,
    rootMidi: 52,
    scale: [0, 3, 5, 7, 10, 12],
    progression: [0, 4, 2, 3],
    wave: 'sawtooth',
    melody: [0, -1, 2, 3, 5, -1, 3, 2, 4, -1, 3, 1, 0, 2, 3, -1],
  },
  {
    id: 'builtin:sprint-138',
    title: 'Accélération 138',
    channel: 'Arcade synthétique intégrée · 138 BPM exact',
    source: 'builtin',
    bpm: 138,
    duration: 88,
    rootMidi: 55,
    scale: [0, 2, 4, 7, 9, 12],
    progression: [0, 3, 4, 1],
    wave: 'square',
    melody: [0, 2, 4, 5, 4, 2, 3, 5, 5, 4, 2, 0, 1, 3, 4, 2],
  },
]);

function midiHz(note) {
  return 440 * Math.pow(2, (note - 69) / 12);
}

/**
 * Calcule le BPM et la phase exacte (en secondes) à partir de 4 taps effectués
 * pendant la lecture YouTube (utilise le temps média réel).
 * @param {number[]} tapMediaTimes
 * @returns {{ bpm: number, phaseSeconds: number, consistencyMs: number } | null}
 */
export function calculateCalibratedBpmAndPhase(tapMediaTimes) {
  if (!Array.isArray(tapMediaTimes) || tapMediaTimes.length < 4) return null;
  const sorted = [...tapMediaTimes].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length < 4) return null;

  const gaps = [];
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap >= 0.25 && gap <= 1.25) gaps.push(gap);
  }
  if (gaps.length < 2) return null;

  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)];
  const maxDev = Math.max(...gaps.map((g) => Math.abs(g - medianGap)));
  const bpm = Math.max(60, Math.min(220, Math.round(60 / medianGap)));
  const beatSec = 60 / bpm;

  // Phase circulaire moyenne modulo beatSec (évite l'erreur de bord entre 0 et beatSec)
  let sumSin = 0;
  let sumCos = 0;
  for (const t of sorted) {
    const angle = (2 * Math.PI * t) / beatSec;
    sumSin += Math.sin(angle);
    sumCos += Math.cos(angle);
  }
  let meanAngle = Math.atan2(sumSin, sumCos);
  if (meanAngle < 0) meanAngle += 2 * Math.PI;
  const phaseSeconds = (meanAngle / (2 * Math.PI)) * beatSec;

  return {
    bpm,
    phaseSeconds: Number(phaseSeconds.toFixed(4)),
    consistencyMs: Math.round(maxDev * 1000),
  };
}

/**
 * Estime conjointement le BPM ET la phase exacte de pulsation (en secondes) à partir
 * d'une liste d'attaques détectées (comb-filter pondéré par le flux).
 * @param {Array<{ time: number, items: Array<{ flux: number, band?: number }> }>} groups
 * @returns {{ bpm: number, phaseSeconds: number, confidence: number } | null}
 */
export function estimateTempoAndPhase(groups) {
  if (!Array.isArray(groups) || groups.length < 8) return null;

  const events = groups
    .map((g) => ({
      time: Number(g.time),
      weight: Math.max(
        0.1,
        (g.items || []).reduce((acc, it) => acc + (Number(it.flux) || 0.2) * (it.band === 0 ? 1.4 : 1.0), 0)
      ),
    }))
    .filter((e) => Number.isFinite(e.time))
    .sort((a, b) => a.time - b.time);

  if (events.length < 8) return null;

  const intervals = [];
  for (let i = 1; i < events.length; i++) {
    const gap = events[i].time - events[i - 1].time;
    if (gap >= 0.22 && gap <= 1.6) intervals.push(gap);
  }
  if (intervals.length < 6) return null;

  // Étape 1 : score de tempo avec léger prior musical centré sur 118 BPM (réduit les erreurs d'octave)
  let bestBpm = 120;
  let bestScore = -1;
  for (let bpm = 68; bpm <= 184; bpm++) {
    let score = 0;
    for (const gap of intervals) {
      const beats = (gap * bpm) / 60;
      const nearest = Math.max(1, Math.round(beats));
      const err = Math.abs(beats - nearest);
      if (err < 0.11) score += 1 - err / 0.11;
    }
    const prior = Math.exp(-Math.pow((bpm - 118) / 48, 2)) * 0.12 + 0.88;
    const weighted = score * prior;
    if (weighted > bestScore) {
      bestScore = weighted;
      bestBpm = bpm;
    }
  }

  const confidence = Math.min(1, bestScore / Math.max(1, intervals.length * 0.72));
  if (confidence < 0.24) return null;

  // Étape 2 : raffinement de la phase circulaire sur la grille bestBpm (pondéré par les basses / flux)
  const beatSec = 60 / bestBpm;
  let bestPhase = 0;
  let bestPhaseScore = -1;
  const steps = 40;
  for (let k = 0; k < steps; k++) {
    const candidatePhase = (k / steps) * beatSec;
    let score = 0;
    for (const ev of events) {
      let dist = ((ev.time - candidatePhase) % beatSec + beatSec) % beatSec;
      if (dist > beatSec * 0.5) dist = beatSec - dist;
      if (dist < 0.055) {
        score += ev.weight * (1 - dist / 0.055);
      }
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = candidatePhase;
    }
  }

  return {
    bpm: bestBpm,
    phaseSeconds: Number(bestPhase.toFixed(4)),
    confidence: Number(confidence.toFixed(3)),
  };
}

/**
 * Lecteur sample-accurate basé sur AudioBufferSourceNode et AudioContext.currentTime.
 * Élimine le jitter de HTMLMediaElement.currentTime sur Safari iOS.
 */
export class LocalBufferPlayer {
  /**
   * @param {AudioContext} ctx
   * @param {AudioBuffer} buffer
   */
  constructor(ctx, buffer) {
    this.ctx = ctx;
    this.buffer = buffer;
    this.source = null;
    this.playing = false;
    this.pausedOffset = 0;
    this.startedCtxTime = 0;
    this.onEnded = null;
  }

  get duration() {
    return this.buffer ? this.buffer.duration : 0;
  }

  getHardwareLatency() {
    if (!this.ctx) return 0;
    const out = Number(this.ctx.outputLatency) || 0;
    const base = Number(this.ctx.baseLatency) || 0;
    return Math.max(0, Math.min(0.4, out + base));
  }

  async play(offsetSeconds = null) {
    this.stopSource();
    if (this.ctx.state !== 'running') {
      try {
        await Promise.race([
          this.ctx.resume(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('AudioContext suspended')), 450)),
        ]);
      } catch {
        throw new Error('AudioContext suspended');
      }
    }
    if (this.ctx.state !== 'running') {
      throw new Error('AudioContext suspended');
    }
    const startOffset = Math.max(
      0,
      Math.min(this.duration, offsetSeconds === null ? this.pausedOffset : Number(offsetSeconds) || 0)
    );
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.ctx.destination);
    src.onended = () => {
      if (this.source === src && this.playing) {
        this.playing = false;
        this.pausedOffset = this.duration;
        this.source = null;
        this.onEnded?.();
      }
    };
    this.source = src;
    this.startedCtxTime = this.ctx.currentTime - startOffset;
    this.pausedOffset = startOffset;
    this.playing = true;
    src.start(0, startOffset);
  }

  pause() {
    if (!this.playing) return;
    this.pausedOffset = this.getCurrentTime();
    this.playing = false;
    this.stopSource();
  }

  stop() {
    this.playing = false;
    this.pausedOffset = 0;
    this.stopSource();
  }

  stopSource() {
    if (!this.source) return;
    const old = this.source;
    this.source = null;
    old.onended = null;
    try {
      old.stop();
      old.disconnect();
    } catch {
      /* already stopped */
    }
  }

  getCurrentTime() {
    if (!this.playing) return this.pausedOffset;
    const raw = this.ctx.currentTime - this.startedCtxTime - this.getHardwareLatency();
    return Math.max(0, Math.min(this.duration, raw));
  }

  dispose() {
    this.stop();
    this.buffer = null;
  }
}

/**
 * Synthétiseur minimal pour effets sonores, pistes intégrées et test de latence audio.
 */
export class SoundEngine {
  constructor({ nowFn = () => performance.now(), contextFactory = null } = {}) {
    this.nowFn = nowFn;
    this.contextFactory = contextFactory;
    this.ctx = null;
    this.enabled = true;
    this.masterGain = null;
    this.limiter = null;
    this.activeTrack = null;
    this.startedCtxTime = 0;
    this.startedPerfSec = 0;
    this.clockUsingCtx = false;
    this.pausedAt = 0;
    this.isPlaying = false;
    this.lastStepScheduled = -1;
    this.unlocked = false;
    this.onStateChange = null;

    // Métronome de calibration latence
    this.metronomeTimer = 0;
    this.metronomeActive = false;
    this.metronomeBeatTimes = [];
    this.metronomeBpm = 120;
    this.onMetronomeBeat = null;
  }

  getAudioState() {
    return this.ctx ? this.ctx.state : 'uninitialized';
  }

  isAudioBlocked() {
    return !this.ctx || this.ctx.state !== 'running';
  }

  _reanchorOnAudioRunning() {
    if (!this.isPlaying || !this.activeTrack || !this.ctx || this.ctx.state !== 'running') return;
    if (this.clockUsingCtx) return;
    const elapsed = Math.max(0, this.nowFn() / 1000 - this.startedPerfSec);
    this.startedCtxTime = this.ctx.currentTime - elapsed;
    this.clockUsingCtx = true;
    const stepSec = 60 / this.activeTrack.bpm / 2;
    this.lastStepScheduled = Math.floor(elapsed / stepSec) - 1;
  }

  ensureContext() {
    if (!this.ctx) {
      let created = null;
      if (typeof this.contextFactory === 'function') {
        created = this.contextFactory();
      } else if (typeof window !== 'undefined') {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try {
          created = new AC({ latencyHint: 'interactive' });
        } catch {
          created = new AC();
        }
      }
      if (!created) return null;
      this.ctx = created;
      if (typeof created.createGain === 'function') {
        this.masterGain = created.createGain();
        this.masterGain.gain.value = 0.88;
        if (typeof created.createDynamicsCompressor === 'function') {
          this.limiter = created.createDynamicsCompressor();
          this.limiter.threshold.value = -8;
          this.limiter.knee.value = 12;
          this.limiter.ratio.value = 6;
          this.limiter.attack.value = 0.004;
          this.limiter.release.value = 0.12;
          this.masterGain.connect(this.limiter);
          this.limiter.connect(created.destination);
        } else {
          this.masterGain.connect(created.destination);
        }
      }
      if (typeof created.addEventListener === 'function') {
        created.addEventListener('statechange', () => {
          if (created.state === 'running') {
            this.unlocked = true;
            this._reanchorOnAudioRunning();
          } else if (this.isPlaying && this.clockUsingCtx) {
            const elapsed = Math.max(0, created.currentTime - this.startedCtxTime - this.getHardwareLatency());
            this.startedPerfSec = this.nowFn() / 1000 - elapsed;
            this.clockUsingCtx = false;
          }
          this.onStateChange?.(created.state);
        });
      }
    }
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      this.ctx.resume?.().catch(() => {});
    }
    return this.ctx;
  }

  /** Déverrouille de façon synchrone Web Audio dans un geste utilisateur (iOS Safari + iframes). */
  unlock() {
    const ctx = this.ensureContext();
    if (!ctx) return 'unavailable';
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try {
        ctx.resume?.().catch(() => {});
      } catch {
        /* ignore */
      }
    }
    // Buffer muet 1 échantillon : indispensable sur Safari iOS et contextes autoplay stricts
    if (!this.unlocked && typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
      try {
        const silent = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0);
        if (ctx.state === 'running') this.unlocked = true;
      } catch {
        /* ignore */
      }
    }
    return ctx.state;
  }

  playTestTone() {
    this.unlock();
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return 'unavailable';
    const base = ctx.currentTime + 0.01;
    [60, 64, 67, 72].forEach((midi, idx) => {
      const t = base + idx * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(midiHz(midi), t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.24, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(t);
      osc.stop(t + 0.26);
    });
    return ctx.state;
  }

  getHardwareLatency() {
    if (!this.ctx) return 0;
    const out = Number(this.ctx.outputLatency) || 0;
    const base = Number(this.ctx.baseLatency) || 0;
    return Math.max(0, Math.min(0.4, out + base));
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  playClick(accent = false, whenOffset = 0.005) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const when = ctx.currentTime + whenOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(accent ? 1320 : 880, when);
    osc.frequency.exponentialRampToValueAtTime(accent ? 660 : 440, when + 0.045);
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.24 : 0.16, when + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(when);
    osc.stop(when + 0.065);
  }

  startMetronome(bpm = 120, onBeat = null) {
    this.stopMetronome();
    this.ensureContext();
    this.metronomeBpm = bpm;
    this.metronomeActive = true;
    this.metronomeBeatTimes = [];
    this.onMetronomeBeat = onBeat;
    const intervalMs = 60000 / bpm;
    let beatCount = 0;

    const tick = () => {
      if (!this.metronomeActive) return;
      const nowPerf = performance.now();
      this.metronomeBeatTimes.push(nowPerf);
      if (this.metronomeBeatTimes.length > 8) this.metronomeBeatTimes.shift();
      this.playClick(beatCount % 4 === 0);
      this.onMetronomeBeat?.(beatCount);
      beatCount++;
      this.metronomeTimer = window.setTimeout(tick, intervalMs);
    };
    tick();
  }

  stopMetronome() {
    this.metronomeActive = false;
    if (this.metronomeTimer) {
      clearTimeout(this.metronomeTimer);
      this.metronomeTimer = 0;
    }
    this.metronomeBeatTimes = [];
    this.onMetronomeBeat = null;
  }

  /** Mesure l'écart signé (ms) entre un tap utilisateur et le clic le plus proche du métronome. */
  measureMetronomeTapOffsetMs(tapPerfMs = performance.now()) {
    if (!this.metronomeBeatTimes.length) return null;
    const intervalMs = 60000 / this.metronomeBpm;
    let bestErr = Infinity;
    for (const bt of this.metronomeBeatTimes) {
      const err = tapPerfMs - bt;
      if (Math.abs(err) < Math.abs(bestErr)) bestErr = err;
    }
    if (Math.abs(bestErr) > intervalMs * 0.45) return null;
    return Math.round(bestErr);
  }

  /**
   * Instrument de frappe à 4 voix : kick, snare, charley et note pluck.
   * Les sons sont déclenchés immédiatement au toucher (pas via un timer JS),
   * avec enveloppes AudioContext pour garder une attaque nette sur iOS.
   */
  playHitTone(lane, grade, activeTrack = null) {
    if (!this.enabled) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    const now = ctx.currentTime + 0.003;
    const perfect = grade === 'PERFECT';
    const velocity = perfect ? 0.2 : grade === 'SUPER' ? 0.15 : 0.11;
    const makeVoice = (type, frequency, peak, attack, decay, endFrequency = frequency) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(frequency, now);
      if (endFrequency !== frequency) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFrequency), now + decay);
      }
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), now + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + decay);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + decay + 0.015);
    };

    const safeLane = ((Number(lane) || 0) % 4 + 4) % 4;
    if (safeLane === 0) {
      // Kick court et grave : pitch-drop pour une attaque physique.
      makeVoice('sine', 145, velocity * 0.95, 0.004, 0.13, 43);
      makeVoice('triangle', 58, velocity * 0.2, 0.002, 0.055);
      return;
    }

    if (safeLane === 1 || safeLane === 2) {
      // Snare / charley : bruit filtré, créé en mémoire, sans fichier externe.
      if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function' && typeof ctx.createBiquadFilter === 'function') {
        const duration = safeLane === 1 ? 0.14 : 0.055;
        const frames = Math.max(1, Math.floor(ctx.sampleRate * duration));
        const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < frames; i++) {
          const fade = Math.pow(1 - i / frames, safeLane === 1 ? 2.4 : 4.5);
          data[i] = (Math.random() * 2 - 1) * fade;
        }
        const noise = ctx.createBufferSource();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();
        noise.buffer = buffer;
        filter.type = safeLane === 1 ? 'bandpass' : 'highpass';
        filter.frequency.setValueAtTime(safeLane === 1 ? 1850 : 6800, now);
        filter.Q.value = safeLane === 1 ? 0.8 : 0.5;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(velocity * (safeLane === 1 ? 0.72 : 0.42), now + 0.003);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
        noise.connect(filter);
        filter.connect(gain);
        gain.connect(this.masterGain);
        noise.start(now);
        noise.stop(now + duration + 0.01);
      } else {
        makeVoice('triangle', safeLane === 1 ? 190 : 920, velocity * 0.65, 0.003, 0.09);
      }
      if (safeLane === 1) makeVoice('triangle', 185, velocity * 0.42, 0.002, 0.085, 105);
      return;
    }

    // Quatrième voie : note courte accordée à la tonalité de la piste.
    const root = activeTrack?.rootMidi ?? 57;
    const scale = activeTrack?.scale ?? [0, 2, 4, 7, 9, 12];
    const midi = root + 12 + scale[3 % scale.length];
    makeVoice(perfect ? 'triangle' : 'sine', midiHz(midi), velocity * 0.8, 0.004, 0.16, midiHz(midi) * 0.985);
  }

  playMissTone() {
    if (!this.enabled) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(75, now + 0.14);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.17);
  }

  /** Démarre l'horloge matérielle AudioContext d'une piste synthétique intégrée (avec repli anti-gel si suspendue). */
  startBuiltinTrack(track) {
    const ctx = this.ensureContext();
    this.activeTrack = track;
    this.pausedAt = 0;
    this.startedPerfSec = this.nowFn() / 1000;
    this.clockUsingCtx = Boolean(ctx && ctx.state === 'running');
    this.startedCtxTime = this.clockUsingCtx ? ctx.currentTime : 0;
    this.isPlaying = true;
    this.lastStepScheduled = -1;
  }

  pauseBuiltinTrack() {
    if (!this.isPlaying) return;
    this.pausedAt = this.getBuiltinTime();
    this.isPlaying = false;
  }

  resumeBuiltinTrack() {
    if (!this.activeTrack || this.isPlaying) return;
    const ctx = this.ensureContext();
    this.startedPerfSec = this.nowFn() / 1000 - this.pausedAt;
    this.clockUsingCtx = Boolean(ctx && ctx.state === 'running');
    this.startedCtxTime = this.clockUsingCtx ? ctx.currentTime - this.pausedAt : 0;
    this.isPlaying = true;
  }

  stopBuiltinTrack() {
    this.isPlaying = false;
    this.pausedAt = 0;
    this.activeTrack = null;
    this.clockUsingCtx = false;
    this.lastStepScheduled = -1;
  }

  getBuiltinTime() {
    if (!this.activeTrack) return 0;
    if (!this.isPlaying) return this.pausedAt;
    if (this.ctx && this.ctx.state === 'running') {
      if (!this.clockUsingCtx) this._reanchorOnAudioRunning();
      const raw = Math.max(0, this.ctx.currentTime - this.startedCtxTime - this.getHardwareLatency());
      return Math.min(this.activeTrack.duration, raw);
    }
    const raw = Math.max(0, this.nowFn() / 1000 - this.startedPerfSec);
    return Math.min(this.activeTrack.duration, raw);
  }

  tickBuiltinAccompaniment(currentTime) {
    if (!this.isPlaying || !this.activeTrack) return;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.masterGain) return;

    const beatSec = 60 / this.activeTrack.bpm;
    const stepSec = beatSec / 2; // croches (2 pas par temps)
    const stepIndex = Math.floor((currentTime + 0.025) / stepSec);
    if (stepIndex < 0 || stepIndex <= this.lastStepScheduled) return;
    // En cas de saut ou reprise tardive, éviter de rejouer un lot d'anciens sons
    if (stepIndex - this.lastStepScheduled > 4) {
      this.lastStepScheduled = stepIndex - 1;
    }
    this.lastStepScheduled = stepIndex;

    const when = ctx.currentTime + 0.005;
    const beatIndex = Math.floor(stepIndex / 2);
    const isDownbeatHalf = stepIndex % 2 === 0;
    const beatInBar = beatIndex % 4;
    const bar = Math.floor(beatIndex / 4);
    const prog = this.activeTrack.progression;
    const rootOffset = prog[bar % prog.length];
    const scale = this.activeTrack.scale;
    const melody = this.activeTrack.melody || [0, 2, 3, 5, 3, 2, 1, 2];
    const melodyDeg = melody[stepIndex % melody.length];

    // Mélodie principale claire et audible sur tous haut-parleurs
    if (melodyDeg >= 0) {
      const mMidi = this.activeTrack.rootMidi + 12 + scale[(melodyDeg + (bar % 2 === 1 ? 1 : 0)) % scale.length];
      const mOsc = ctx.createOscillator();
      const mGain = ctx.createGain();
      const mFilter = ctx.createBiquadFilter();
      const wave = this.activeTrack.wave || 'triangle';
      mOsc.type = wave;
      mOsc.frequency.setValueAtTime(midiHz(mMidi), when);
      mFilter.type = 'lowpass';
      mFilter.frequency.setValueAtTime(wave === 'triangle' ? 3200 : 1900, when);
      mFilter.frequency.exponentialRampToValueAtTime(wave === 'triangle' ? 1200 : 760, when + stepSec * 0.9);
      const peak = wave === 'triangle' ? 0.2 : 0.11;
      mGain.gain.setValueAtTime(0.0001, when);
      mGain.gain.exponentialRampToValueAtTime(peak, when + 0.008);
      mGain.gain.exponentialRampToValueAtTime(0.0001, when + stepSec * 1.15);
      mOsc.connect(mFilter);
      mFilter.connect(mGain);
      mGain.connect(this.masterGain);
      mOsc.start(when);
      mOsc.stop(when + stepSec * 1.2);
    }

    // Hi-hat léger sur chaque croche (accent sur contretemps)
    const len = Math.floor(ctx.sampleRate * 0.036);
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 6800;
    const hGain = ctx.createGain();
    hGain.gain.setValueAtTime(isDownbeatHalf ? 0.045 : 0.07, when);
    hGain.gain.exponentialRampToValueAtTime(0.0001, when + 0.034);
    noise.connect(hp);
    hp.connect(hGain);
    hGain.connect(this.masterGain);
    noise.start(when);
    noise.stop(when + 0.038);

    if (!isDownbeatHalf) return;

    // Kick franc sur temps 0 et 2 (ou tous les temps pour tempo >= 120)
    if (beatInBar === 0 || beatInBar === 2 || this.activeTrack.bpm >= 120) {
      const kOsc = ctx.createOscillator();
      const kGain = ctx.createGain();
      kOsc.type = 'sine';
      kOsc.frequency.setValueAtTime(132, when);
      kOsc.frequency.exponentialRampToValueAtTime(44, when + 0.14);
      kGain.gain.setValueAtTime(0.0001, when);
      kGain.gain.exponentialRampToValueAtTime(beatInBar % 2 === 0 ? 0.34 : 0.22, when + 0.005);
      kGain.gain.exponentialRampToValueAtTime(0.0001, when + 0.19);
      kOsc.connect(kGain);
      kGain.connect(this.masterGain);
      kOsc.start(when);
      kOsc.stop(when + 0.21);
    }

    // Basse ronde sur chaque temps
    const bassMidi = this.activeTrack.rootMidi - 12 + rootOffset;
    const bOsc = ctx.createOscillator();
    const bGain = ctx.createGain();
    bOsc.type = 'triangle';
    bOsc.frequency.setValueAtTime(midiHz(bassMidi), when);
    bGain.gain.setValueAtTime(0.0001, when);
    bGain.gain.exponentialRampToValueAtTime(0.2, when + 0.01);
    bGain.gain.exponentialRampToValueAtTime(0.0001, when + beatSec * 0.82);
    bOsc.connect(bGain);
    bGain.connect(this.masterGain);
    bOsc.start(when);
    bOsc.stop(when + beatSec * 0.86);

    // Nappe d'accord douce au début de chaque mesure
    if (beatInBar === 0) {
      [0, 2, 4].forEach((degreeIdx) => {
        const noteMidi = this.activeTrack.rootMidi + scale[(degreeIdx + rootOffset) % scale.length];
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(midiHz(noteMidi), when);
        gain.gain.setValueAtTime(0.0001, when);
        gain.gain.exponentialRampToValueAtTime(0.085, when + 0.035);
        gain.gain.exponentialRampToValueAtTime(0.0001, when + beatSec * 3.4);
        osc.connect(gain);
        gain.connect(this.masterGain);
        osc.start(when);
        osc.stop(when + beatSec * 3.5);
      });
    }
  }
}

/**
 * Analyse locale haute résolution d'un fichier audio importé :
 *  - 4 bandes de fréquences via OfflineAudioContext
 *  - hop 10 ms (100 Hz) pour précision rythmique élevée
 *  - compression logarithmique (meilleure sensibilité aux attaques douces ET fortes)
 *  - interpolation parabolique du pic pour un calage sub-frame (~2–5 ms)
 *  - retourne l'AudioBuffer décodé pour lecture sample-accurate !
 *
 * @param {File} file
 * @param {string} difficulty
 */
export async function analyzeLocalAudioFile(file, difficulty = 'normal') {
  const AC = window.AudioContext || window.webkitAudioContext;
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC || !Offline) {
    throw new Error('Analyse audio hors ligne non prise en charge sur ce navigateur.');
  }

  const ctx = new AC({ latencyHint: 'interactive' });
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  } finally {
    ctx.close().catch(() => {});
  }

  const analysisRate = Math.min(22050, decoded.sampleRate);
  const offline = new Offline(4, Math.ceil(decoded.duration * analysisRate), analysisRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  const merger = offline.createChannelMerger(4);
  const filters = [
    { type: 'lowpass', frequency: 155, q: 0.8 },       // Kick / sub-bass
    { type: 'bandpass', frequency: 380, q: 0.85 },     // Bas-médiums / corps
    { type: 'bandpass', frequency: 1500, q: 0.78 },    // Snare / voix / lead
    { type: 'highpass', frequency: 4200, q: 0.72 },    // Hi-hats / transitoires secs
  ];
  filters.forEach((spec, idx) => {
    const f = offline.createBiquadFilter();
    f.type = spec.type;
    f.frequency.value = spec.frequency;
    f.Q.value = spec.q;
    source.connect(f);
    f.connect(merger, 0, idx);
  });
  merger.connect(offline.destination);
  source.start(0);
  const bands = await offline.startRendering();

  const channels = Array.from({ length: 4 }, (_, i) => bands.getChannelData(i));
  const sr = bands.sampleRate;
  const win = Math.max(256, Math.floor(sr * 0.022)); // fenêtre 22 ms
  const hop = Math.max(128, Math.floor(sr * 0.01));  // résolution 10 ms (100 Hz)
  const hopSec = hop / sr;
  const fluxes = Array.from({ length: 4 }, () => []);

  for (let start = 0; start + win < bands.length; start += hop) {
    for (let b = 0; b < 4; b++) {
      const data = channels[b];
      let sum = 0;
      for (let k = 0; k < win; k++) {
        const s = data[start + k];
        sum += s * s;
      }
      const level = Math.sqrt(sum / win);
      // Compression logarithmique pour équilibrer attaques faibles et grosses basses
      const compressed = Math.log1p(level * 14);
      const rows = fluxes[b];
      const prev = rows.length ? rows[rows.length - 1].compressed : 0;
      rows.push({
        time: start / sr,
        level,
        compressed,
        flux: Math.max(0, compressed - prev),
      });
    }
  }

  const segCount = 8;
  const segLen = decoded.duration / segCount;
  const laneProfiles = Array.from({ length: segCount }, (_, seg) => {
    const from = seg * segLen;
    const to = (seg + 1) * segLen;
    const strengths = fluxes.map((rows) => {
      let sum = 0;
      let count = 0;
      for (const r of rows) {
        if (r.time >= from && r.time < to) {
          sum += r.flux;
          count++;
        }
      }
      return count ? sum / count : 0;
    });
    const ranked = [0, 1, 2, 3].sort((a, b) => strengths[b] - strengths[a] || a - b);
    const scale = Math.max(...strengths, 0.000001);
    const rotation = hashSeed(strengths.map((v) => Math.round((v / scale) * 100)).join('-') + '|' + seg) % 4;
    const map = [];
    ranked.forEach((band, rank) => { map[band] = (rank + rotation) % 4; });
    return map;
  });

  const fingerprint = hashSeed(laneProfiles.map((m) => m.join('')).join('|') + '|' + Math.round(decoded.duration));

  const candidates = [];
  for (let b = 0; b < 4; b++) {
    const rows = fluxes[b];
    const positive = rows.map((r) => r.flux).filter((v) => v > 0).sort((a, c) => a - c);
    if (!positive.length) continue;
    const q = (p) => positive[Math.min(positive.length - 1, Math.floor((positive.length - 1) * p))];
    const globalThreshold = Math.max(q(0.64) * 0.9, q(0.88) * 0.28, 0.008);
    let lastPeak = -1;

    for (let i = 3; i < rows.length - 3; i++) {
      const row = rows[i];
      const y0 = rows[i - 1].flux;
      const y1 = row.flux;
      const y2 = rows[i + 1].flux;
      const localMax = y1 >= y0 && y1 > y2;
      if (!localMax) continue;

      const hist = rows.slice(Math.max(0, i - 45), i).map((it) => it.flux).sort((a, c) => a - c);
      const localMedian = hist.length ? hist[Math.floor(hist.length * 0.55)] : 0;
      const threshold = Math.max(globalThreshold, localMedian * 2.25, 0.008);
      const prominence = y1 - Math.max(rows[i - 3].flux, rows[i + 3].flux) * 0.32;

      if (y1 > threshold && prominence > threshold * 0.28 && row.time - lastPeak >= 0.075) {
        // Interpolation parabolique sub-frame pour caler le pic au plus près de la transitoire réelle
        const denom = y0 - 2 * y1 + y2;
        const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / denom)) : 0;
        const exactTime = Math.max(0, row.time + delta * hopSec);
        candidates.push({ time: exactTime, band: b, flux: y1 });
        lastPeak = exactTime;
      }
    }
  }

  candidates.sort((a, b) => a.time - b.time || b.flux - a.flux);
  const groups = [];
  for (const c of candidates) {
    const last = groups[groups.length - 1];
    if (last && c.time - last.time <= 0.045) {
      if (!last.items.some((it) => it.band === c.band)) last.items.push(c);
    } else {
      groups.push({ time: c.time, items: [c] });
    }
  }

  for (const g of groups) {
    for (const ev of g.items) {
      const rows = fluxes[ev.band];
      const idx = rows.findIndex((r) => r.time >= ev.time);
      const peak = rows[Math.max(0, idx)]?.level || 0;
      const hist = rows.slice(Math.max(0, idx - 32), Math.max(0, idx - 2)).map((r) => r.level).sort((a, c) => a - c);
      const baseline = hist.length ? hist[Math.floor(hist.length * 0.5)] : 0;
      const threshold = Math.max(baseline + (peak - baseline) * 0.32, peak * 0.2, 0.00012);
      let end = ev.time;
      let quiet = 0;
      for (let j = Math.max(0, idx + 1); j < rows.length && rows[j].time < ev.time + 1.65; j++) {
        if (rows[j].level < threshold) quiet++;
        else quiet = 0;
        if (quiet >= 8) {
          end = rows[Math.max(idx, j - 6)].time;
          break;
        }
        end = rows[j].time;
      }
      const measured = end - ev.time;
      ev.duration = measured >= 0.32 ? Math.min(1.65, Math.max(0.45, measured)) : 0;
    }
  }

  const tempoInfo = estimateTempoAndPhase(groups);
  const chart = buildChartFromAudioGroups(groups, {
    difficulty,
    duration: decoded.duration,
    laneProfiles,
    fingerprint,
  });

  return {
    groups,
    laneProfiles,
    fingerprint,
    duration: decoded.duration,
    audioBuffer: decoded,
    detectedBpm: tempoInfo?.bpm ?? null,
    detectedPhaseSeconds: tempoInfo?.phaseSeconds ?? 0,
    tempoConfidence: tempoInfo?.confidence ?? 0,
    chart,
  };
}
