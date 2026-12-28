/**
 * GameEngine — Moteur de simulation temps réel indépendant du DOM.
 *
 * Toutes les coordonnées verticales sont calculées à partir de l'horloge musicale :
 *   headY(t) = lineY - (note.time - t) * pxPerSec
 *   tailY(t) = lineY - (note.endTime - t) * pxPerSec
 *
 * Zéro dépendance au framerate. Supporte pause, reprise, buffering, seek,
 * changement de BPM, changement de difficulté et tests automatisés complets.
 */
import { getDifficultyProfile } from './chart-generator.js';
import {
  HOLD_STATES,
  RELEASE_TOLERANCES,
  initHoldNote,
  startHold,
  releaseHold,
  suspendActiveHolds,
  resumeSuspendedHolds,
  updateHolds,
} from './hold-manager.js';

export const LANE_COUNT = 4;

export const SCROLL_SPEED_PRESETS = Object.freeze({
  slow: { id: 'slow', label: 'Lente', multiplier: 0.8 },
  normal: { id: 'normal', label: 'Normale', multiplier: 1.0 },
  fast: { id: 'fast', label: 'Rapide', multiplier: 1.25 },
});

export class GameEngine {
  /**
   * @param {Object} options
   * @param {import('./music-clock.js').MusicClock} options.clock
   * @param {string} [options.difficulty]
   * @param {string} [options.releaseToleranceMode] 'strict' | 'normal' | 'lenient'
   * @param {string} [options.scrollSpeed] 'slow' | 'normal' | 'fast'
   * @param {number} [options.maxLives]
   * @param {number} [options.stageHeight]
   * @param {number} [options.hitLineRatio] Position verticale relative de la ligne de frappe (ex. 0.84)
   */
  constructor({
    clock,
    difficulty = 'normal',
    releaseToleranceMode = 'normal',
    scrollSpeed = 'normal',
    maxLives = 3,
    stageHeight = 640,
    hitLineRatio = 0.84,
  }) {
    this.clock = clock;
    this.difficulty = difficulty;
    this.profile = getDifficultyProfile(difficulty);
    this.releaseToleranceMode = releaseToleranceMode;
    this.releaseTolerance = RELEASE_TOLERANCES[releaseToleranceMode] ?? RELEASE_TOLERANCES.normal;
    this.scrollSpeed = scrollSpeed;
    this.maxLives = maxLives;

    this.stageHeight = Math.max(240, stageHeight);
    this.hitLineRatio = hitLineRatio;

    this.chart = [];
    this.chartCursor = 0;
    this.activeNotes = [];
    this.heldLanes = new Set();

    this.state = 'idle'; // 'idle' | 'playing' | 'paused' | 'buffering' | 'ended'
    this.score = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.hits = 0;
    this.misses = 0;
    this.perfects = 0;
    this.supers = 0;
    this.goods = 0;
    this.lives = maxLives;
    this.endReason = '';
    this.lastJudgement = null;
    this.hitOffsets = []; // (tapTime - note.time) en secondes pour détecter une dérive constante
  }

  /** @param {number} height */
  setStageHeight(height) {
    if (Number.isFinite(height) && height >= 200) {
      this.stageHeight = height;
    }
  }

  /** @param {string} difficulty */
  setDifficulty(difficulty) {
    this.difficulty = difficulty;
    this.profile = getDifficultyProfile(difficulty);
  }

  /** @param {string} mode 'strict' | 'normal' | 'lenient' */
  setReleaseTolerance(mode) {
    this.releaseToleranceMode = mode;
    this.releaseTolerance = RELEASE_TOLERANCES[mode] ?? RELEASE_TOLERANCES.normal;
  }

  /** @param {string} speed 'slow' | 'normal' | 'fast' */
  setScrollSpeed(speed) {
    this.scrollSpeed = SCROLL_SPEED_PRESETS[speed] ? speed : 'normal';
  }

  /** Position Y en pixels de la ligne de frappe dans le plateau. */
  getHitLineY() {
    return Math.round(this.stageHeight * this.hitLineRatio);
  }

  /** Durée en secondes pour parcourir du haut du plateau à la ligne de frappe. */
  getTravelSeconds() {
    const preset = SCROLL_SPEED_PRESETS[this.scrollSpeed] || SCROLL_SPEED_PRESETS.normal;
    return this.profile.defaultTravelSec / preset.multiplier;
  }

  /** Vitesse de défilement en pixels / seconde (constante par difficulté/vitesse). */
  getPixelsPerSecond() {
    return this.getHitLineY() / Math.max(0.4, this.getTravelSeconds());
  }

  /** Hauteur ergonomique d'une tuile normale (grande et facile à toucher sur iPhone). */
  getTapTileHeight() {
    return Math.max(76, Math.min(118, Math.round(this.stageHeight * 0.145)));
  }

  /**
   * Calcule la géométrie exacte d'une note à l'instant musical donné.
   * @returns {{ headY: number, tailY: number, topY: number, height: number, bottomY: number, visible: boolean }}
   */
  computeNoteGeometry(note, musicalTime = this.clock.getMusicalTime()) {
    const lineY = this.getHitLineY();
    const pxPerSec = this.getPixelsPerSecond();
    const headY = lineY - (note.time - musicalTime) * pxPerSec;

    if (note.isHold) {
      const tailY = lineY - (note.endTime - musicalTime) * pxPerSec;
      // Pendant le maintien actif, la base visuelle reste ancrée sur la ligne de frappe
      // pendant que la queue descend vers la ligne : zéro drift garanti !
      const clippedBottom = note.holdState === HOLD_STATES.ACTIVE
        ? Math.max(tailY, Math.min(headY, lineY))
        : headY;
      const height = Math.max(12, clippedBottom - tailY);
      const topY = clippedBottom - height;
      const visible = clippedBottom >= -40 && topY <= this.stageHeight + 60;
      return { headY, tailY, topY, height, bottomY: clippedBottom, visible };
    }

    const tapHeight = this.getTapTileHeight();
    const topY = headY - tapHeight;
    const visible = headY >= -40 && topY <= this.stageHeight + 60;
    return { headY, tailY: topY, topY, height: tapHeight, bottomY: headY, visible };
  }

  /**
   * Charge une nouvelle partition et prépare la partie.
   * @param {Array<object>} notes
   * @param {number} [startTime]
   */
  loadChart(notes, startTime = 0) {
    const safeStartTime = Number.isFinite(startTime) ? Math.max(0, startTime) : 0;
    this.chart = (Array.isArray(notes) ? notes : [])
      .filter((note) => note && typeof note === 'object')
      .filter((note) => Number.isFinite(note.time) && note.time >= 0)
      .filter((note) => Number.isInteger(note.lane) && note.lane >= 0 && note.lane < LANE_COUNT)
      .map((note) => {
        const rawDuration = Number.isFinite(note.duration)
          ? note.duration
          : Number.isFinite(note.endTime) ? note.endTime - note.time : 0;
        if (rawDuration < 0) return null;
        return initHoldNote({ ...note, duration: rawDuration });
      })
      .filter(Boolean)
      .sort((a, b) => a.time - b.time || a.lane - b.lane);
    this.activeNotes = [];
    this.heldLanes.clear();
    this.chartCursor = 0;

    // Ignore les notes déjà passées avant l'heure de départ
    while (this.chartCursor < this.chart.length && this.chart[this.chartCursor].time < safeStartTime - 0.05) {
      this.chartCursor++;
    }

    this.score = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.hits = 0;
    this.misses = 0;
    this.perfects = 0;
    this.supers = 0;
    this.goods = 0;
    this.lives = this.maxLives;
    this.endReason = '';
    this.lastJudgement = null;
    this.hitOffsets = [];
  }

  start() {
    this.state = 'playing';
  }

  pause() {
    if (this.state !== 'playing') return;
    this.state = 'paused';
    this.heldLanes.clear();
    suspendActiveHolds(this.activeNotes, this.clock.getMusicalTime());
  }

  buffer() {
    if (this.state !== 'playing') return;
    this.state = 'buffering';
    suspendActiveHolds(this.activeNotes, this.clock.getMusicalTime());
  }

  resume() {
    if (this.state !== 'paused' && this.state !== 'buffering') return;
    this.state = 'playing';
    resumeSuspendedHolds(this.activeNotes, this.clock.getMusicalTime(), this.heldLanes, 0.5);
  }

  end(reason = 'Partie terminée') {
    this.state = 'ended';
    this.endReason = reason;
    this.heldLanes.clear();
  }

  /**
   * Recale proprement le curseur et les notes actives après un seek avant ou arrière.
   */
  handleSeek(musicalTime = this.clock.getMusicalTime()) {
    const travel = this.getTravelSeconds();
    this.activeNotes = [];
    this.heldLanes.clear();

    // Repositionne le curseur au premier événement qui n'est pas déjà trop loin dans le passé
    let cursor = 0;
    while (
      cursor < this.chart.length &&
      this.chart[cursor].time < musicalTime + 0.05
    ) {
      cursor++;
    }
    this.chartCursor = cursor;

    // On réinitialise les notes à venir pour éviter tout état résiduel
    for (let i = cursor; i < this.chart.length; i++) {
      const note = this.chart[i];
      if (note.time <= musicalTime + travel) {
        initHoldNote(note);
        this.activeNotes.push({ ...note });
        this.chartCursor = i + 1;
      } else {
        break;
      }
    }
  }

  /**
   * Fait avancer le moteur d'un tick basé sur le temps musical de l'horloge.
   * @returns {{ events: Array<object>, spawned: Array<object>, removed: Array<object>, musicalTime: number }}
   */
  step() {
    const events = [];
    const spawned = [];
    const removed = [];

    if (this.state !== 'playing') {
      return { events, spawned, removed, musicalTime: this.clock.getMusicalTime() };
    }

    const tickInfo = this.clock.tick();
    const musicalTime = tickInfo.musicalTime;

    if (tickInfo.seeked) {
      this.handleSeek(musicalTime);
      events.push({ type: 'seek', delta: tickInfo.seekDelta, musicalTime });
    }

    // 1. Programmer les notes à l'avance selon travelSeconds
    const travel = this.getTravelSeconds();
    while (
      this.chartCursor < this.chart.length &&
      this.chart[this.chartCursor].time - travel <= musicalTime
    ) {
      const template = this.chart[this.chartCursor++];
      // Ignore uniquement les notes très anciennes (> 3 s, ex. suspension système extrême)
      if (template.endTime < musicalTime - 3.0) continue;
      const instance = initHoldNote({ ...template });
      this.activeNotes.push(instance);
      spawned.push(instance);
    }

    // 2. Mettre à jour les maintiens actifs / suspendus
    const holdOutcome = updateHolds(this.activeNotes, musicalTime, this.releaseTolerance);
    for (const item of holdOutcome.completed) {
      this._recordHit(item.note, 'PERFECT', true);
      removed.push(item.note);
      events.push({ type: 'hold-complete', note: item.note, grade: 'HOLD PARFAIT', lane: item.note.lane });
    }
    for (const item of holdOutcome.failed) {
      removed.push(item.note);
      const died = this._recordMiss(item.note, item.reason);
      events.push({ type: 'miss', note: item.note, reason: item.reason, lane: item.note.lane });
      if (died) return { events, spawned, removed, musicalTime };
    }

    // 3. Vérifier les notes manquées (tête dépassée sans être jouée)
    const remaining = [];
    for (const note of this.activeNotes) {
      if (removed.includes(note)) continue;

      if (note.isHold && (note.holdState === HOLD_STATES.ACTIVE || note.holdState === HOLD_STATES.SUSPENDED)) {
        remaining.push(note);
        continue;
      }

      if (note.time < musicalTime - this.profile.missLateSec) {
        removed.push(note);
        const died = this._recordMiss(note, 'Note ratée');
        events.push({ type: 'miss', note, reason: 'Note ratée', lane: note.lane });
        if (died) {
          this.activeNotes = remaining;
          return { events, spawned, removed, musicalTime };
        }
        continue;
      }
      remaining.push(note);
    }
    this.activeNotes = remaining;

    return { events, spawned, removed, musicalTime };
  }

  /**
   * Traite un appui sur une voie (tactile ou clavier).
   * @param {number} lane 0..3
   * @param {number|null} pointerY Coordonnée Y optionnelle dans le plateau (confort tactile iPhone)
   * @param {{ pointerId?: number|null, inputKey?: string|null }} [source]
   * @returns {object} Résultat d'action
   */
  pressLane(lane, pointerY = null, source = {}) {
    if (this.state !== 'playing') return { type: 'ignored' };
    if (!Number.isInteger(lane) || lane < 0 || lane >= LANE_COUNT) return { type: 'ignored' };
    const safeSource = source && typeof source === 'object' ? source : {};

    this.heldLanes.add(lane);
    const musicalTime = this.clock.getMusicalTime();
    const lineY = this.getHitLineY();
    const candidates = this.activeNotes
      .filter((n) => n.lane === lane && n.holdState !== HOLD_STATES.COMPLETED && n.holdState !== HOLD_STATES.FAILED)
      .sort((a, b) => Math.abs(a.time - musicalTime) - Math.abs(b.time - musicalTime));

    if (!candidates.length) {
      // Un appui dans une voie vide est ignoré (ne pénalise pas injustement sur mobile)
      return { type: 'empty', lane };
    }

    // Priorité 1 : reprendre un maintien suspendu après pause
    const suspended = candidates.find((n) => n.isHold && n.holdState === HOLD_STATES.SUSPENDED);
    if (suspended) {
      startHold(suspended, musicalTime, safeSource);
      return { type: 'hold-resume', note: suspended, lane };
    }

    // Priorité 2 : note directement touchée sous le doigt (toute la hauteur + marge confortable)
    let target = null;
    if (pointerY !== null && Number.isFinite(pointerY)) {
      const touchPad = 36;
      target = candidates.find((n) => {
        if (n.holdState === HOLD_STATES.ACTIVE) return false;
        const g = this.computeNoteGeometry(n, musicalTime);
        return pointerY >= g.topY - touchPad && pointerY <= g.bottomY + touchPad;
      }) || null;
    }

    // Sinon la note la plus proche de l'instant musical
    if (!target) {
      target = candidates.find((n) => n.holdState !== HOLD_STATES.ACTIVE) || null;
    }
    if (!target) return { type: 'ignored' };

    const signedError = musicalTime - target.time; // >0 = en retard, <0 = en avance
    const timeError = Math.abs(signedError);
    const geo = this.computeNoteGeometry(target, musicalTime);
    const pixelError = Math.abs(geo.headY - lineY);

    // Une note encore trop loin de la zone de frappe est ignorée si le doigt n'a pas touché la tuile
    const inTimingWindow =
      timeError <= this.profile.goodWindowSec * 1.15 ||
      pixelError <= this.profile.hitWindowPx;

    if (!inTimingWindow) {
      // Ignore les appuis très précoces pour éviter les morts accidentelles sur iPhone
      return { type: 'too-early', note: target, lane, timeError };
    }

    this._recordTimingOffset(signedError);

    // Note longue : démarre le maintien
    if (target.isHold) {
      startHold(target, musicalTime, safeSource);
      const grade = this._gradeFromError(timeError);
      this.lastJudgement = { label: 'MAINTIENS', grade, lane, at: musicalTime };
      return { type: 'hold-start', note: target, grade, lane, timeError, signedError };
    }

    // Note simple / spéciale : validation immédiate
    const grade = this._gradeFromError(timeError);
    this._recordHit(target, grade, false);
    this.activeNotes = this.activeNotes.filter((n) => n !== target);
    return { type: 'hit', note: target, grade, lane, timeError, signedError, score: this.score, combo: this.combo };
  }

  /**
   * Traite le relâchement d'une voie (tactile ou clavier).
   * @param {number} lane
   */
  releaseLane(lane) {
    if (!Number.isInteger(lane) || lane < 0 || lane >= LANE_COUNT) return { type: 'ignored' };
    this.heldLanes.delete(lane);
    if (this.state !== 'playing') return { type: 'ignored' };

    const activeHold = this.activeNotes.find(
      (n) => n.lane === lane && n.isHold && n.holdState === HOLD_STATES.ACTIVE
    );
    if (!activeHold) return { type: 'ignored' };

    const result = releaseHold(activeHold, this.clock.getMusicalTime(), this.releaseTolerance);
    if (!result) return { type: 'ignored' };

    this.activeNotes = this.activeNotes.filter((n) => n !== activeHold);

    if (result.success) {
      this._recordHit(activeHold, result.grade || 'SUPER', true, result.partial ? Math.max(0, Math.min(1, result.progress ?? 0)) : 1);
      return {
        type: 'hold-complete',
        note: activeHold,
        grade: result.grade === 'PERFECT' ? 'HOLD PARFAIT' : result.grade,
        lane,
        error: result.error,
      };
    }

    const died = this._recordMiss(activeHold, result.reason);
    return {
      type: 'miss',
      note: activeHold,
      reason: result.reason,
      lane,
      error: result.error,
      gameOver: died,
    };
  }

  /** Pourcentage de précision [0..100]. */
  getAccuracy() {
    const total = this.hits + this.misses;
    if (!total) return 100;
    const weighted = this.perfects + this.supers * 0.85 + this.goods * 0.6;
    return Math.round((weighted / total) * 100);
  }

  /** Résumé compact pour l'écran de fin de partie. */
  getSummary() {
    return {
      score: this.score,
      accuracy: this.getAccuracy(),
      combo: this.combo,
      maxCombo: this.maxCombo,
      hits: this.hits,
      misses: this.misses,
      perfects: this.perfects,
      supers: this.supers,
      goods: this.goods,
      lives: this.lives,
      reason: this.endReason,
    };
  }

  /**
   * Calcule le décalage médian des derniers appuis du joueur pour suggérer un recalage précis.
   * Retourne null si trop peu d'échantillons, si la variance est élevée, ou si la synchro est déjà bonne (< 20 ms).
   * @returns {{ deltaMs: number, sampleCount: number, spreadMs: number } | null}
   */
  getRecommendedOffsetMs() {
    if (this.hitOffsets.length < 8) return null;
    const sorted = [...this.hitOffsets].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const absDevs = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = absDevs[Math.floor(absDevs.length / 2)];
    const deltaMs = Math.round(median * 1000);
    const spreadMs = Math.round(mad * 1000);

    // Ignorer si la dispersion est trop grande (> 48 ms = taps irréguliers) ou si déjà calé (|delta| < 20 ms)
    if (spreadMs > 48 || Math.abs(deltaMs) < 20) return null;
    return { deltaMs: Math.max(-250, Math.min(250, deltaMs)), sampleCount: sorted.length, spreadMs };
  }

  clearHitOffsets() {
    this.hitOffsets = [];
  }

  _recordTimingOffset(signedErrorSec) {
    if (!Number.isFinite(signedErrorSec) || Math.abs(signedErrorSec) > 0.25) return;
    this.hitOffsets.push(signedErrorSec);
    if (this.hitOffsets.length > 24) this.hitOffsets.shift();
  }

  _gradeFromError(timeError) {
    if (timeError <= this.profile.perfectWindowSec) return 'PERFECT';
    if (timeError <= this.profile.superWindowSec) return 'SUPER';
    return 'GOOD';
  }

  _recordHit(note, grade, isHoldCompletion, completionFactor = 1) {
    this.hits++;
    this.combo++;
    if (this.combo > this.maxCombo) this.maxCombo = this.combo;

    if (grade === 'PERFECT') this.perfects++;
    else if (grade === 'SUPER') this.supers++;
    else this.goods++;

    const multiplier = 1 + Math.min(3, Math.floor(this.combo / 15)) * 0.25;
    const base = isHoldCompletion ? 240 : (note.accent ? 160 : 100);
    const gradeFactor = grade === 'PERFECT' ? 1.25 : grade === 'SUPER' ? 1.0 : 0.72;
    this.score += Math.round(base * gradeFactor * multiplier * Math.max(0.2, Math.min(1, completionFactor)));

    this.lastJudgement = {
      label: isHoldCompletion ? 'HOLD PARFAIT' : (grade === 'PERFECT' ? 'PARFAIT' : grade === 'SUPER' ? 'SUPER' : 'BIEN'),
      grade,
      lane: note.lane,
      at: this.clock.getMusicalTime(),
    };
  }

  _recordMiss(note, reason) {
    this.misses++;
    this.combo = 0;
    this.lives = Math.max(0, this.lives - 1);
    this.lastJudgement = {
      label: reason || 'RATÉ',
      grade: 'MISS',
      lane: note.lane,
      at: this.clock.getMusicalTime(),
    };
    if (this.lives <= 0) {
      this.end('Plus de vies');
      return true;
    }
    return false;
  }
}
