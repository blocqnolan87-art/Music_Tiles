/**
 * Storage — Persistance locale sûre (records, calibrations BPM/phase, préférences).
 */
const KEYS = Object.freeze({
  BEST_GLOBAL: 'musicTilesBestV3',
  LEGACY_BEST: 'musicTilesBestV2',
  TRACK_BESTS: 'musicTilesTrackBestsV1',
  TRACK_CALIBRATION: 'musicTilesCalibrationV1',
  SETTINGS: 'musicTilesSettingsV1',
});

function readRaw(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeRaw(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
      return true;
    }
  } catch {
    /* ignore quota / privacy mode */
  }
  return false;
}

function readJson(key, fallback) {
  const raw = readRaw(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function getGlobalBest() {
  const current = Number(readRaw(KEYS.BEST_GLOBAL) || 0);
  const legacy = Number(readRaw(KEYS.LEGACY_BEST) || 0);
  return Math.max(current, legacy, 0);
}

export function getTrackBest(trackId) {
  if (!trackId) return 0;
  const map = readJson(KEYS.TRACK_BESTS, {});
  return Number(map[trackId] || 0);
}

/**
 * Enregistre le score et indique s'il s'agit d'un nouveau record.
 * @returns {{ isNewGlobalBest: boolean, isNewTrackBest: boolean, globalBest: number, trackBest: number }}
 */
export function saveScore(trackId, score) {
  const cleanScore = Math.max(0, Math.round(Number(score) || 0));
  const prevGlobal = getGlobalBest();
  const isNewGlobalBest = cleanScore > prevGlobal;
  if (isNewGlobalBest) writeRaw(KEYS.BEST_GLOBAL, String(cleanScore));

  let trackBest = getTrackBest(trackId);
  let isNewTrackBest = false;
  if (trackId) {
    const map = readJson(KEYS.TRACK_BESTS, {});
    if (cleanScore > trackBest) {
      map[trackId] = cleanScore;
      trackBest = cleanScore;
      isNewTrackBest = true;
      writeRaw(KEYS.TRACK_BESTS, JSON.stringify(map));
    }
  }

  return {
    isNewGlobalBest,
    isNewTrackBest,
    globalBest: Math.max(prevGlobal, cleanScore),
    trackBest,
  };
}

export function getTrackCalibration(trackId) {
  if (!trackId) return null;
  const map = readJson(KEYS.TRACK_CALIBRATION, {});
  return map[trackId] || null;
}

export function saveTrackCalibration(trackId, { bpm, phaseMs, source }) {
  if (!trackId) return;
  const map = readJson(KEYS.TRACK_CALIBRATION, {});
  map[trackId] = {
    bpm: Math.max(60, Math.min(220, Math.round(Number(bpm) || 120))),
    phaseMs: Math.max(-500, Math.min(500, Math.round(Number(phaseMs) || 0))),
    source: String(source || 'calibré manuellement'),
    updatedAt: Date.now(),
  };
  writeRaw(KEYS.TRACK_CALIBRATION, JSON.stringify(map));
}

export function loadSettings() {
  const defaults = {
    difficulty: 'normal',
    scrollSpeed: 'normal',
    releaseTolerance: 'normal',
    tileStyle: 'classic',
    soundFx: true,
    phaseMs: 0,
    tileSkin: 'pulse-rings',
  };
  const saved = readJson(KEYS.SETTINGS, {});
  return {
    difficulty: ['easy', 'normal', 'hard'].includes(saved.difficulty) ? saved.difficulty : defaults.difficulty,
    scrollSpeed: ['slow', 'normal', 'fast'].includes(saved.scrollSpeed) ? saved.scrollSpeed : defaults.scrollSpeed,
    releaseTolerance: ['strict', 'normal', 'lenient'].includes(saved.releaseTolerance) ? saved.releaseTolerance : defaults.releaseTolerance,
    tileStyle: ['classic', 'pulse'].includes(saved.tileStyle) ? saved.tileStyle : defaults.tileStyle,
    soundFx: typeof saved.soundFx === 'boolean' ? saved.soundFx : defaults.soundFx,
    phaseMs: Number.isFinite(Number(saved.phaseMs)) ? Math.max(-500, Math.min(500, Number(saved.phaseMs))) : 0,
    tileSkin: ['classic', 'pulse-rings'].includes(saved.tileSkin) ? saved.tileSkin : defaults.tileSkin,
  };
}

export function saveSettings(partial) {
  const merged = { ...loadSettings(), ...partial };
  writeRaw(KEYS.SETTINGS, JSON.stringify(merged));
  return merged;
}
