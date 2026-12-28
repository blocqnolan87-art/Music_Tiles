/**
 * ChartGenerator — Générateur de partitions musicales indépendant de l'affichage.
 *
 * Gère :
 *  - Notes simples, doubles notes (accords), accents spéciaux, silences et notes longues.
 *  - Progression structurée par sections (Intro, Couplet, Montée, Refrain/Drop, Pont, Outro).
 *  - Protection anti-répétition (anti-jack excessif, anti-sauts impossibles, anti-chevauchement
 *    avec la queue des notes longues sur une même voie).
 *  - Trois vraies difficultés : 'easy' (Détente), 'normal' (Classique), 'hard' (Expert).
 *  - Générateur séparé pour l'analyse audio locale (vraies attaques détectées sur fichier).
 *
 * Honnêteté technique : en mode YouTube, le générateur produit une partition algorithmique
 * calée sur le BPM estimé/calibré et la phase choisie — jamais une analyse PCM brute.
 */

export const DIFFICULTY_PROFILES = Object.freeze({
  easy: {
    id: 'easy',
    label: 'Détente',
    hitWindowPx: 148,
    perfectWindowSec: 0.085,
    superWindowSec: 0.145,
    goodWindowSec: 0.23,
    missLateSec: 0.25,
    maxChord: 1,
    allowOffbeats: false,
    allowSixteenths: false,
    holdProbability: 0.14,
    doubleProbability: 0,
    specialProbability: 0.08,
    densityScale: 0.72,
    minSameLaneGapBeats: 1.0,
    minGlobalGapSec: 0.26,
    defaultTravelSec: 1.75,
  },
  normal: {
    id: 'normal',
    label: 'Classique',
    hitWindowPx: 118,
    perfectWindowSec: 0.062,
    superWindowSec: 0.115,
    goodWindowSec: 0.18,
    missLateSec: 0.21,
    maxChord: 2,
    allowOffbeats: true,
    allowSixteenths: false,
    holdProbability: 0.2,
    doubleProbability: 0.12,
    specialProbability: 0.14,
    densityScale: 1.0,
    minSameLaneGapBeats: 0.5,
    minGlobalGapSec: 0.14,
    defaultTravelSec: 1.4,
  },
  hard: {
    id: 'hard',
    label: 'Expert',
    hitWindowPx: 92,
    perfectWindowSec: 0.048,
    superWindowSec: 0.09,
    goodWindowSec: 0.145,
    missLateSec: 0.17,
    maxChord: 2,
    allowOffbeats: true,
    allowSixteenths: true,
    holdProbability: 0.22,
    doubleProbability: 0.24,
    specialProbability: 0.2,
    densityScale: 1.28,
    minSameLaneGapBeats: 0.5,
    minGlobalGapSec: 0.095,
    defaultTravelSec: 1.15,
  },
});

export function getDifficultyProfile(difficulty) {
  return DIFFICULTY_PROFILES[difficulty] || DIFFICULTY_PROFILES.normal;
}

/** Hash FNV-1a 32 bits déterministe pour générer une partition unique par morceau. */
export function hashSeed(text) {
  const s = String(text || 'music-tiles');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** PRNG Mulberry32 déterministe. */
export function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Estime un style musical à partir du titre / métadonnées (utilisé uniquement pour le tempo de départ). */
export function detectStyle(text) {
  const s = String(text || '').toLowerCase();
  if (/(edm|electro|electronic|techno|house|dance|trance|dubstep|dnb|drum and bass|remix|club|dj set|hardstyle)/.test(s)) return 'electro';
  if (/(rap|hip.?hop|trap|drill|freestyle|booba|nekfeu|orelsan|jul|ninho|gazo|werenoi|sch|damso|laylow|kendrick|drake)/.test(s)) return 'rap';
  if (/(rock|metal|punk|guitar|nirvana|metallica|ac.?dc|linkin park|indochine|queen|muse)/.test(s)) return 'rock';
  if (/(pop|k.?pop|taylor swift|dua lipa|ariana|billie eilish|miley|olivia rodrigo|weeknd|stromae)/.test(s)) return 'pop';
  if (/(acoustic|lofi|lo-fi|chill|relax|jazz|piano|classical|classique|ambient|instrumental|unplugged)/.test(s)) return 'chill';
  return 'default';
}

export const STYLE_BASE_BPM = Object.freeze({
  electro: 126,
  rap: 94,
  rock: 120,
  pop: 116,
  chill: 84,
  default: 112,
});

/** Estime un BPM indicatif depuis le titre/description/style (jamais présenté comme analyse PCM). */
export function estimateTempoFromMetadata(metadataText) {
  const text = String(metadataText || '');
  const explicit = text.match(/\b(\d{2,3})\s*(?:bpm|beats?\s*per\s*minute)\b/i);
  if (explicit) {
    const val = Number(explicit[1]);
    if (val >= 60 && val <= 210) {
      return { bpm: Math.round(val), source: 'BPM indiqué dans les métadonnées', style: detectStyle(text) };
    }
  }
  const style = detectStyle(text);
  return { bpm: STYLE_BASE_BPM[style] || 112, source: 'BPM estimé selon le style', style };
}

/** Détermine la section musicale et son niveau d'énergie [0..1]. */
export function getSectionAtBeat(beatIndex, totalBeats = 0) {
  const bar = Math.floor(Math.max(0, beatIndex) / 4);
  if (totalBeats > 32) {
    const ratio = beatIndex / totalBeats;
    if (ratio < 0.12) return { name: 'Intro', energy: 0.55, isRestAllowed: true };
    if (ratio < 0.30) return { name: 'Couplet', energy: 0.72, isRestAllowed: true };
    if (ratio < 0.44) return { name: 'Montée', energy: 0.88, isRestAllowed: false };
    if (ratio < 0.68) return { name: 'Refrain', energy: 1.0, isRestAllowed: false };
    if (ratio < 0.80) return { name: 'Pont', energy: 0.64, isRestAllowed: true };
    if (ratio < 0.94) return { name: 'Final', energy: 1.0, isRestAllowed: false };
    return { name: 'Outro', energy: 0.5, isRestAllowed: true };
  }
  // Cycle structuré de 32 mesures si la durée totale n'est pas encore connue
  const cycle = bar % 32;
  if (cycle < 4) return { name: 'Intro', energy: 0.58, isRestAllowed: true };
  if (cycle < 12) return { name: 'Couplet', energy: 0.74, isRestAllowed: true };
  if (cycle < 16) return { name: 'Montée', energy: 0.88, isRestAllowed: false };
  if (cycle < 24) return { name: 'Refrain', energy: 1.0, isRestAllowed: false };
  if (cycle < 28) return { name: 'Pont', energy: 0.62, isRestAllowed: true };
  return { name: 'Final', energy: 0.95, isRestAllowed: false };
}

/**
 * Motifs de voies musicalement naturels (escaliers, alternances, arcs, réponses).
 * Évite les répétitions mécaniques grâce à la combinaison motif + inversion + rotation.
 */
const PHRASE_MOTIFS = [
  [0, 1, 2, 3],
  [3, 2, 1, 0],
  [0, 2, 1, 3],
  [3, 1, 2, 0],
  [1, 2, 0, 3],
  [2, 1, 3, 0],
  [0, 1, 3, 2],
  [2, 3, 1, 0],
  [1, 0, 2, 1],
  [2, 3, 1, 2],
];

/**
 * Génère une partition algorithmique complète à l'avance (ou pour une fenêtre temporelle).
 *
 * @param {Object} options
 * @param {string} [options.trackId]
 * @param {string} [options.title]
 * @param {number} [options.bpm]
 * @param {string} [options.difficulty] 'easy' | 'normal' | 'hard'
 * @param {number} [options.durationSeconds]
 * @param {number} [options.startTimeSeconds] Heure de début de la première note (pré-roll)
 * @param {number} [options.fromBeat] Utilisé pour l'extension en flux continu
 * @param {number} [options.toBeat]
 * @param {number} [options.leadInSeconds]
 */
export function generateChart({
  trackId = 'track',
  title = '',
  bpm = 120,
  difficulty = 'normal',
  durationSeconds = 180,
  startTimeSeconds = 0,
  fromBeat = null,
  toBeat = null,
} = {}) {
  const safeBpm = Math.max(60, Math.min(220, Number(bpm) || 120));
  const safeDurationSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0
    ? durationSeconds
    : 180;
  const safeStartTimeSeconds = Number.isFinite(startTimeSeconds) ? Math.max(0, startTimeSeconds) : 0;
  const beatSec = 60 / safeBpm;
  const profile = getDifficultyProfile(difficulty);
  const style = detectStyle(title);
  const seed = hashSeed(`${trackId}|${title}|${style}`);
  const rng = createRng(seed);

  const totalBeats = Math.max(1, Math.floor(safeDurationSeconds / beatSec));
  const beginBeat = fromBeat === null ? 0 : Math.max(0, Math.floor(fromBeat));
  const endBeat = toBeat === null ? totalBeats : Math.min(totalBeats, Math.ceil(toBeat));

  /** @type {Array<{id:string,time:number,endTime:number,duration:number,lane:number,type:'tap'|'hold'|'special',isChord:boolean,accent:boolean,beat:number}>} */
  const notes = [];
  // Heure de libération de chaque voie (empêche tout chevauchement sur une même colonne)
  const laneBusyUntil = [-10, -10, -10, -10];
  let lastLane = Math.floor(rng() * 4);
  let lastGlobalTime = -10;
  let sameLaneStreak = 0;
  let noteCounter = 0;
  let activeMotif = PHRASE_MOTIFS[seed % PHRASE_MOTIFS.length];
  let motifPos = 0;
  let barDirection = rng() > 0.5 ? 1 : -1;

  const pickNextLane = (avoidLanes, minTime, preferAdjacent = false) => {
    const candidates = [0, 1, 2, 3].filter(
      (lane) => !avoidLanes.has(lane) && minTime >= laneBusyUntil[lane]
    );
    if (!candidates.length) return null;

    // Suivre le motif courant s'il est valide et non répétitif
    const desiredBase = activeMotif[motifPos % activeMotif.length];
    const desired = barDirection === 1 ? desiredBase : 3 - desiredBase;
    motifPos++;

    if (candidates.includes(desired) && !(desired === lastLane && sameLaneStreak >= 1)) {
      return desired;
    }

    // Score ergonomique : favorise les déplacements fluides sur iPhone (voisins ou opposé propre)
    const scored = candidates.map((lane) => {
      const dist = Math.abs(lane - lastLane);
      let weight = 1 + rng() * 0.6;
      if (preferAdjacent && dist === 1) weight += 1.4;
      if (dist === 0) weight -= sameLaneStreak >= 1 ? 3.5 : 0.8;
      if (dist === 3 && !preferAdjacent) weight -= 0.35; // évite les allers-retours extrêmes permanents
      return { lane, weight };
    });
    scored.sort((a, b) => b.weight - a.weight);
    return scored[0].lane;
  };

  const pushNote = (time, lane, duration, { isChord = false, accent = false, beat = 0 } = {}) => {
    if (time < safeStartTimeSeconds - 0.001 || time >= safeDurationSeconds) return false;
    if (time < laneBusyUntil[lane] - 0.001) return false;
    const isHold = duration >= 0.22;
    const safeDuration = isHold ? duration : 0;
    const endTime = Math.min(safeDurationSeconds, time + safeDuration);
    const type = isHold ? 'hold' : (accent ? 'special' : 'tap');

    notes.push({
      id: `n-${seed.toString(36)}-${beat.toFixed(2)}-${lane}-${noteCounter++}`,
      time: Number(time.toFixed(4)),
      endTime: Number(endTime.toFixed(4)),
      duration: Number(safeDuration.toFixed(4)),
      lane,
      type,
      isHold,
      isChord,
      accent,
      beat,
    });

    const minClearanceSec = Math.max(
      profile.minGlobalGapSec,
      beatSec * profile.minSameLaneGapBeats * (isHold ? 0.6 : 0.85)
    );
    laneBusyUntil[lane] = endTime + (isHold ? Math.max(0.18, beatSec * 0.45) : minClearanceSec);
    if (lane === lastLane) sameLaneStreak++;
    else sameLaneStreak = 0;
    lastLane = lane;
    lastGlobalTime = Math.max(lastGlobalTime, time);
    return true;
  };

  // Construction par mesures (4 temps) pour une musicalité cohérente
  const startBar = Math.floor(beginBeat / 4);
  const endBar = Math.ceil(endBeat / 4);

  for (let bar = startBar; bar < endBar; bar++) {
    const barBeat = bar * 4;
    const section = getSectionAtBeat(barBeat, totalBeats);

    // Changement de motif toutes les 2 mesures pour éviter la monotonie mécanique
    if (bar % 2 === 0) {
      const nextIdx = Math.floor(rng() * PHRASE_MOTIFS.length);
      activeMotif = PHRASE_MOTIFS[nextIdx];
      barDirection = rng() > 0.45 ? 1 : -1;
      motifPos = 0;
    }

    // Respiration musicale (silence intentionnel) sur la fin d'une phrase de 4 mesures
    const isPhraseBreak = bar > 0 && bar % 4 === 3 && section.isRestAllowed && rng() < (difficulty === 'easy' ? 0.55 : 0.28);

    for (let stepInBar = 0; stepInBar < 4; stepInBar++) {
      const beatIndex = barBeat + stepInBar;
      if (beatIndex < beginBeat || beatIndex >= endBeat) continue;

      const beatTime = startTimeSeconds + beatIndex * beatSec;
      const isDownbeat = stepInBar === 0;
      const isBackbeat = stepInBar === 2;

      // Silence intentionnel sur le dernier temps de la phrase
      if (isPhraseBreak && stepInBar >= 3) continue;

      // En Détente, on saute occasionnellement les temps faibles pour respirer
      const skipWeakBeat =
        difficulty === 'easy' &&
        !isDownbeat &&
        !isBackbeat &&
        rng() < (section.energy < 0.7 ? 0.58 : 0.32);

      if (skipWeakBeat) continue;

      // En Classique / Intro, léger espace sur certains temps faibles
      if (
        difficulty === 'normal' &&
        section.name === 'Intro' &&
        !isDownbeat &&
        !isBackbeat &&
        rng() < 0.42
      ) {
        continue;
      }

      // Détermine si ce temps porte une note longue
      const canPlaceHold =
        (isDownbeat || isBackbeat || (difficulty === 'hard' && rng() < 0.25)) &&
        !isPhraseBreak &&
        rng() < profile.holdProbability * (section.name === 'Pont' ? 1.45 : section.energy);

      const usedLanes = new Set();
      let holdDuration = 0;

      if (canPlaceHold) {
        const beatChoices = difficulty === 'easy' ? [1.5, 2] : difficulty === 'hard' ? [1, 1.5, 2] : [1.5, 2];
        const lenBeats = beatChoices[Math.floor(rng() * beatChoices.length)];
        // Ne pas dépasser la durée totale du morceau ni créer un maintien absurde
        holdDuration = Math.min(2.2, Math.max(0, safeDurationSeconds - beatTime), Math.max(0.45, lenBeats * beatSec));
      }

      const mainLane = pickNextLane(usedLanes, beatTime, !isDownbeat);
      if (mainLane !== null && beatTime - lastGlobalTime >= profile.minGlobalGapSec * 0.9) {
        usedLanes.add(mainLane);
        const isAccent = !canPlaceHold && (isDownbeat || (section.energy > 0.85 && isBackbeat)) && rng() < profile.specialProbability * 2.2;
        pushNote(beatTime, mainLane, holdDuration, { accent: isAccent, beat: beatIndex });

        // Double note (accord) synchronisée sur les accents forts en Classique / Expert
        const wantDouble =
          profile.maxChord >= 2 &&
          !canPlaceHold &&
          (isDownbeat || isBackbeat || (difficulty === 'hard' && section.energy >= 0.88)) &&
          rng() < profile.doubleProbability * (section.energy >= 0.9 ? 1.35 : 0.75);

        if (wantDouble) {
          // Préfère une paire ergonomique à deux pouces (ex: 0+2, 1+3, 0+3)
          const partnerPref = mainLane === 0 ? [2, 3, 1] : mainLane === 1 ? [3, 2, 0] : mainLane === 2 ? [0, 1, 3] : [1, 0, 2];
          const partner = partnerPref.find((l) => !usedLanes.has(l) && beatTime >= laneBusyUntil[l]);
          if (partner !== undefined) {
            usedLanes.add(partner);
            pushNote(beatTime, partner, 0, { isChord: true, accent: true, beat: beatIndex });
          }
        }
      }

      // Contretemps (croches) pour Classique et Expert
      if (
        profile.allowOffbeats &&
        !isPhraseBreak &&
        stepInBar < 4 &&
        beatSec * 0.5 >= profile.minGlobalGapSec
      ) {
        const offbeatChance =
          (difficulty === 'hard' ? 0.56 : 0.24) *
          section.energy *
          (style === 'electro' || style === 'rap' ? 1.15 : 0.92);

        if (rng() < offbeatChance) {
          const halfTime = beatTime + beatSec * 0.5;
          const offLane = pickNextLane(new Set(), halfTime, true);
          if (offLane !== null) {
            pushNote(halfTime, offLane, 0, { beat: beatIndex + 0.5 });
          }
        }
      }

      // Subdivisions rapides (doubles croches) réservées à Expert sur les montées / refrains
      if (
        profile.allowSixteenths &&
        section.energy >= 0.88 &&
        !isPhraseBreak &&
        beatSec * 0.25 >= profile.minGlobalGapSec &&
        rng() < 0.16 &&
        stepInBar === 3
      ) {
        for (const sub of [0.25, 0.75]) {
          const subTime = beatTime + beatSec * sub;
          const subLane = pickNextLane(new Set(), subTime, true);
          if (subLane !== null) {
            pushNote(subTime, subLane, 0, { beat: beatIndex + sub });
          }
        }
      }
    }
  }

  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
  return {
    notes,
    bpm: safeBpm,
    difficulty: profile.id,
    style,
    seed,
    durationSeconds: safeDurationSeconds,
    source: 'algorithmic',
  };
}

/**
 * Construit une partition jouable à partir des vraies attaques détectées sur un fichier audio local.
 * Garantit l'absence de chevauchement sur une même voie et respecte la difficulté choisie.
 */
export function buildChartFromAudioGroups(groups, {
  difficulty = 'normal',
  duration = 120,
  laneProfiles = [],
  fingerprint = 0,
  startTimeSeconds = 0,
} = {}) {
  const profile = getDifficultyProfile(difficulty);
  const maxChord = profile.maxChord;
  const minLaneGap = difficulty === 'easy' ? 0.22 : difficulty === 'hard' ? 0.085 : 0.135;
  const notes = [];
  const laneBusyUntil = [-10, -10, -10, -10];
  let idx = 0;
  const safeStart = Number.isFinite(startTimeSeconds) ? Math.max(0, startTimeSeconds) : 0;
  const safeDurationSeconds = Number.isFinite(duration) && duration > 0 ? duration : 120;
  const safeFingerprint = Number.isFinite(fingerprint) ? Math.trunc(fingerprint) : 0;

  // Les données d'analyse audio peuvent être incomplètes (fichier court, silence,
  // décodage partiel). Les filtrer ici évite de propager NaN vers les voies/temps.
  const sortedGroups = (Array.isArray(groups) ? groups : [])
    .filter((group) => group && Number.isFinite(group.time) && Array.isArray(group.items))
    .map((group) => ({
      time: group.time,
      items: group.items.filter((event) =>
        event &&
        Number.isFinite(event.band) &&
        Number.isFinite(event.flux) &&
        Number.isFinite(event.duration ?? 0)
      ).map((event) => ({
        band: Math.max(0, Math.min(3, Math.trunc(event.band))),
        flux: Math.max(0, event.flux),
        duration: Math.max(0, event.duration ?? 0),
      })),
    }))
    .filter((group) => group.items.length > 0 && group.time < safeDurationSeconds)
    .map((group) => ({
      ...group,
      // Une attaque peut être détectée près de la fin du fichier : une note
      // longue ne doit jamais dépasser la durée réellement disponible.
      items: group.items.map((event) => ({
        ...event,
        duration: Math.min(event.duration, Math.max(0, safeDurationSeconds - group.time)),
      })),
    }))
    .sort((a, b) => a.time - b.time);

  for (const group of sortedGroups) {
    if (group.time < safeStart) continue;
    const chosen = group.items.slice().sort((a, b) => b.flux - a.flux).slice(0, maxChord);
    const usedLanes = new Set();
    const maxFlux = Math.max(0.000001, ...group.items.map((it) => it.flux));

    chosen.forEach((event, itemIndex) => {
      const maxDur = difficulty === 'hard' ? 1.5 : difficulty === 'normal' ? 1.15 : 0.85;
      const rawDuration = Math.min(maxDur, event.duration);
      const isHold = rawDuration >= 0.28;
      const safeDuration = isHold ? rawDuration : 0;

      const segment = Math.min(7, Math.max(0, Math.floor(group.time / Math.max(0.001, safeDurationSeconds / 8))));
      const laneMap = Array.isArray(laneProfiles[segment]) ? laneProfiles[segment] : [0, 1, 2, 3];
      const mappedLane = laneMap[event.band];
      let lane = Number.isInteger(mappedLane) && mappedLane >= 0 && mappedLane < 4
        ? mappedLane
        : event.band;

      const intensity = event.flux / maxFlux;
      if (intensity > 0.84 && chosen.length === 1) {
        lane = (lane + (safeFingerprint % 3 === 0 ? 1 : 0)) % 4;
      }

      // Trouver une voie libre si la voie cible est occupée par une note longue ou un impact trop proche
      let resolved = lane;
      let found = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        const candidate = (lane + attempt) % 4;
        if (!usedLanes.has(candidate) && group.time >= laneBusyUntil[candidate]) {
          resolved = candidate;
          found = true;
          break;
        }
      }
      if (!found) return;

      usedLanes.add(resolved);
      const isChord = itemIndex > 0;
      const isAccent = isChord || (!isHold && intensity > 0.92 && event.band === 0);
      const endTime = group.time + safeDuration;

      notes.push({
        id: `a-${idx++}-${resolved}`,
        time: Number(group.time.toFixed(4)),
        endTime: Number(endTime.toFixed(4)),
        duration: Number(safeDuration.toFixed(4)),
        lane: resolved,
        type: isHold ? 'hold' : (isAccent ? 'special' : 'tap'),
        isHold,
        isChord,
        accent: isAccent,
        sourceBand: event.band,
      });

      laneBusyUntil[resolved] = endTime + (isHold ? 0.14 : minLaneGap);
    });
  }

  notes.sort((a, b) => a.time - b.time || a.lane - b.lane);
  return {
    notes,
    difficulty: profile.id,
    durationSeconds: safeDurationSeconds,
    source: 'local-audio-analysis',
  };
}

/** Estimation du tempo à partir d'attaques détectées sur un fichier audio local. */
export function estimateTempoFromGroups(groups) {
  const times = groups.map((g) => g.time).filter(Number.isFinite).sort((a, b) => a - b);
  const intervals = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap >= 0.24 && gap <= 1.6) intervals.push(gap);
  }
  if (intervals.length < 8) return null;

  let best = { bpm: 0, score: 0 };
  for (let bpm = 70; bpm <= 180; bpm++) {
    let score = 0;
    for (const gap of intervals) {
      const beats = (gap * bpm) / 60;
      const nearest = Math.max(1, Math.round(beats));
      const error = Math.abs(beats - nearest);
      if (error < 0.13) score += 1 - error / 0.13;
    }
    const adjusted = score - Math.abs(bpm - 112) * 0.0015;
    if (adjusted > best.score) best = { bpm, score: adjusted };
  }
  return best.score >= intervals.length * 0.22 ? best.bpm : null;
}
