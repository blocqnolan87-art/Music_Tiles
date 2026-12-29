import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MusicClock } from '../js/music-clock.js';
import {
  HOLD_STATES,
  RELEASE_TOLERANCES,
  initHoldNote,
  startHold,
  computeHoldProgress,
  suspendActiveHolds,
  resumeSuspendedHolds,
  releaseHold,
} from '../js/hold-manager.js';
import {
  generateChart,
  estimateTempoFromMetadata,
  buildChartFromAudioGroups,
  estimateTempoFromGroups,
  getDifficultyProfile,
} from '../js/chart-generator.js';
import { GameEngine } from '../js/game-engine.js';
import { parseYouTubeVideoId } from '../js/youtube-controller.js';
import {
  BUILTIN_TRACKS,
  SoundEngine,
  estimateTempoAndPhase,
  calculateCalibratedBpmAndPhase,
} from '../js/audio-analyzer.js';

/** Utilitaire : horloge virtuelle déterministe simulant YouTube (paliers 200 ms). */
function createVirtualEnv({ steppedIntervalMs = 200 } = {}) {
  let perfMs = 0;
  let realMediaSec = 0;
  let reportedMediaSec = 0;
  let lastReportPerf = 0;
  let playing = false;

  const advance = (ms) => {
    perfMs += ms;
    if (playing) {
      realMediaSec += ms / 1000;
      if (perfMs - lastReportPerf >= steppedIntervalMs) {
        reportedMediaSec = realMediaSec;
        lastReportPerf = perfMs;
      }
    }
  };

  const setMedia = (sec) => {
    realMediaSec = sec;
    reportedMediaSec = sec;
    lastReportPerf = perfMs;
  };

  const clock = new MusicClock({
    nowFn: () => perfMs,
    mediaTimeFn: () => reportedMediaSec,
  });

  return {
    clock,
    advance,
    setMedia,
    setPlaying: (v) => { playing = v; },
    getRealMedia: () => realMediaSec,
    getPerfMs: () => perfMs,
  };
}

test('MusicClock interpole fluidement entre les paliers YouTube (60 FPS)', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 250 });
  env.setPlaying(true);
  env.clock.start(0);

  const samples = [];
  for (let i = 0; i < 15; i++) {
    env.advance(16.67);
    samples.push(env.clock.tick().musicalTime);
  }

  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i] > samples[i - 1], `temps doit être strictement croissant (${samples[i - 1]} -> ${samples[i]})`);
  }
  const expected = 15 * 0.01667;
  assert.ok(Math.abs(samples.at(-1) - expected) < 0.01, `dérive trop grande : ${samples.at(-1)} vs ${expected}`);
});

test('MusicClock fige le temps en pause et en buffering, puis reprend sans saut', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 100 });
  env.setPlaying(true);
  env.clock.start(0);
  env.advance(1000);
  const beforePause = env.clock.tick().musicalTime;
  assert.ok(Math.abs(beforePause - 1.0) < 0.02);

  // Pause
  env.setPlaying(false);
  env.clock.pause();
  env.advance(3000);
  assert.equal(env.clock.tick().musicalTime, beforePause);

  // Resume
  env.setPlaying(true);
  env.clock.resume(env.getRealMedia());
  env.advance(500);
  const afterResume = env.clock.tick().musicalTime;
  assert.ok(Math.abs(afterResume - 1.5) < 0.03, `attendu ~1.5s, obtenu ${afterResume}`);

  // Buffering
  env.setPlaying(false);
  env.clock.buffer();
  env.advance(2000);
  assert.ok(Math.abs(env.clock.tick().musicalTime - afterResume) < 0.001);

  env.setPlaying(true);
  env.clock.resume(env.getRealMedia());
  env.advance(250);
  assert.ok(Math.abs(env.clock.tick().musicalTime - 1.75) < 0.03);
});

test('MusicClock ignore une mesure YouTube périmée reçue dans PAUSED', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 200 });
  env.setPlaying(true);
  env.clock.start(0);
  env.advance(700);
  const predicted = env.clock.getRawTime();
  assert.ok(predicted >= 0.69 && predicted <= 0.71);

  // Le callback PAUSED arrive avec le dernier palier, inférieur à la prédiction.
  env.clock.pause(0.6);
  const frozen = env.clock.getRawTime();
  assert.ok(Math.abs(frozen - predicted) < 0.001);
  env.advance(5000);
  assert.ok(Math.abs(env.clock.getRawTime() - frozen) < 0.001);
});

test('MusicClock conserve une mesure de pause plus avancée que la prédiction', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 200 });
  env.setPlaying(true);
  env.clock.start(0);
  env.advance(700);
  env.clock.pause(0.82);
  assert.ok(Math.abs(env.clock.getRawTime() - 0.82) < 0.001);
});

test('MusicClock détecte les seeks avant et arrière', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  env.setPlaying(true);
  env.clock.start(0);
  env.advance(2000);
  env.clock.tick();

  // Seek avant
  env.setMedia(18.5);
  env.advance(16);
  const fwd = env.clock.tick();
  assert.equal(fwd.seeked, true);
  assert.ok(Math.abs(fwd.musicalTime - 18.5) < 0.05);

  // Seek arrière
  env.setMedia(4.0);
  env.advance(16);
  const back = env.clock.tick();
  assert.equal(back.seeked, true);
  assert.ok(Math.abs(back.musicalTime - 4.0) < 0.05);
});

test('MusicClock applique la phase musicale (+ / -)', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  env.setPlaying(true);
  env.clock.setPhaseOffset(0.12);
  env.clock.start(1.0);
  assert.ok(Math.abs(env.clock.getMusicalTime() - 0.88) < 0.001);

  env.clock.setPhaseOffset(-0.08);
  assert.ok(Math.abs(env.clock.getMusicalTime() - 1.08) < 0.001);
});

test('GameEngine positionne exactement les tuiles sur la ligne de frappe aux dimensions iPhone', () => {
  const viewports = [
    { name: 'iPhone SE', height: 560 },
    { name: 'iPhone 14', height: 700 },
    { name: 'iPhone 15 Pro Max', height: 810 },
  ];

  for (const vp of viewports) {
    const env = createVirtualEnv({ steppedIntervalMs: 16 });
    const engine = new GameEngine({ clock: env.clock, stageHeight: vp.height, difficulty: 'normal' });
    const note = initHoldNote({ id: 't1', time: 2.0, duration: 0, lane: 1 });
    engine.loadChart([note], 0);
    env.setPlaying(true);
    env.clock.start(2.0);
    engine.start();

    const geo = engine.computeNoteGeometry(note, 2.0);
    assert.equal(Math.round(geo.headY), engine.getHitLineY(), `${vp.name}: headY doit égaler hitLineY à t=note.time`);
    assert.ok(geo.height >= 76, `${vp.name}: tuile trop petite pour le tactile (${geo.height}px)`);
  }
});

test('GameEngine programme les tuiles en avance selon travelSeconds', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700, difficulty: 'normal' });
  const travel = engine.getTravelSeconds();
  engine.loadChart([{ id: 'n1', time: 5.0, duration: 0, lane: 0 }], 0);

  env.setPlaying(true);
  env.clock.start(0);
  engine.start();

  // Avant la fenêtre de spawn
  env.advance(Math.max(100, (5.0 - travel - 0.3) * 1000));
  assert.equal(engine.step().spawned.length, 0);

  // Juste dans la fenêtre de spawn
  env.advance(400);
  const res = engine.step();
  assert.equal(res.spawned.length, 1);
  assert.equal(res.spawned[0].id, 'n1');
});

test('HoldManager : progression exacte, relâchement trop tôt vs réussi vs tolérance', () => {
  const note = initHoldNote({ id: 'h1', time: 2.0, duration: 1.0, lane: 2 });
  assert.equal(note.isHold, true);
  assert.equal(note.endTime, 3.0);

  assert.equal(startHold(note, 2.01, { pointerId: 1 }), true);
  assert.equal(note.holdState, HOLD_STATES.ACTIVE);
  assert.ok(Math.abs(computeHoldProgress(note, 2.5) - 0.5) < 0.001);

  // Relâché bien trop tôt -> échec
  const early = releaseHold({ ...note }, 2.3, RELEASE_TOLERANCES.strict);
  assert.equal(early.success, false);
  assert.equal(early.reason, 'Relâché trop tôt');

  // Relâché dans la tolérance -> succès
  const ok = releaseHold({ ...note }, 2.94, RELEASE_TOLERANCES.normal);
  assert.equal(ok.success, true);
  assert.equal(ok.grade, 'PERFECT');

  // Strict échoue à -0.20s mais souple réussit
  const strictFail = releaseHold({ ...note }, 2.75, RELEASE_TOLERANCES.strict);
  const lenientOk = releaseHold({ ...note }, 2.86, RELEASE_TOLERANCES.lenient);
  assert.equal(strictFail.success, false);
  assert.equal(lenientOk.success, true);
});

test('Notes longues : survivent à une pause, reprise et buffering sans rester bloquées', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700, difficulty: 'normal' });
  const hold = { id: 'hold-pause', time: 2.0, duration: 1.2, lane: 0 };
  engine.loadChart([hold], 0);

  env.setPlaying(true);
  env.setMedia(2.0);
  env.clock.start(2.0);
  engine.start();
  engine.step();

  // Appui sur la tête de la note longue
  const startRes = engine.pressLane(0, null, { pointerId: 7 });
  assert.equal(startRes.type, 'hold-start');

  // Avance de 0.5s puis pause
  env.advance(500);
  engine.step();
  env.setPlaying(false);
  env.clock.pause();
  engine.pause();
  assert.equal(engine.activeNotes[0].holdState, HOLD_STATES.SUSPENDED);
  const frozenProgress = engine.activeNotes[0].holdProgress;
  assert.ok(frozenProgress > 0.35 && frozenProgress < 0.5);

  // Reste en pause 5 secondes : ne doit ni disparaître ni échouer
  env.advance(5000);
  assert.equal(engine.step().removed.length, 0);
  assert.equal(engine.activeNotes.length, 1);

  // Reprise sans doigt -> grâce puis reprise manuelle réussie
  env.setPlaying(true);
  env.clock.resume(env.getRealMedia());
  engine.resume();
  const resumeRes = engine.pressLane(0, null, { pointerId: 8 });
  assert.equal(resumeRes.type, 'hold-resume');
  assert.equal(engine.activeNotes[0].holdState, HOLD_STATES.ACTIVE);

  // Va jusqu'à la fin (reste 0.7s) et relâche au bon moment
  env.advance(700);
  engine.step();
  const rel = engine.releaseLane(0);
  assert.equal(rel.type, 'hold-complete');
  assert.equal(engine.activeNotes.length, 0);
});

test('Notes longues : si non reprises après la pause, expirent proprement (jamais bloquées)', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700 });
  engine.loadChart([{ id: 'hold-stuck', time: 2.0, duration: 2.0, lane: 1 }], 0);
  env.setPlaying(true);
  env.setMedia(2.0);
  env.clock.start(2.0);
  engine.start();
  engine.step();
  engine.pressLane(1);

  env.setPlaying(false);
  env.clock.pause();
  engine.pause();

  env.setPlaying(true);
  env.clock.resume(env.getRealMedia());
  engine.resume();
  env.advance(900); // dépasse la fenêtre de grâce de 0.5s
  const outcome = engine.step();
  assert.equal(outcome.removed.length, 1);
  assert.equal(engine.activeNotes.length, 0);
  assert.equal(engine.lives, 2);
});

test('suspendActiveHolds + resumeSuspendedHolds conservent les voies déjà maintenues', () => {
  const note = initHoldNote({ id: 'h2', time: 1.0, duration: 1.5, lane: 3 });
  startHold(note, 1.0);
  suspendActiveHolds([note], 1.4);
  assert.equal(note.holdState, HOLD_STATES.SUSPENDED);
  resumeSuspendedHolds([note], 1.4, new Set([3]));
  assert.equal(note.holdState, HOLD_STATES.ACTIVE);
});

test('GameEngine se recalibre proprement après un seek YouTube', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700 });
  engine.loadChart([
    { id: 'early', time: 2.0, duration: 0, lane: 0 },
    { id: 'mid', time: 10.0, duration: 0, lane: 2 },
    { id: 'late', time: 20.0, duration: 0, lane: 3 },
  ], 0);

  env.setPlaying(true);
  env.setMedia(0.8);
  env.clock.start(0.8);
  engine.start();
  engine.step();
  assert.equal(engine.activeNotes.length, 1);

  // Seek avant à 9.6s : la note à 10s doit apparaître, pas celle à 2s
  env.setMedia(9.6);
  env.advance(16);
  const res = engine.step();
  assert.ok(res.events.some((e) => e.type === 'seek'));
  assert.equal(engine.activeNotes.some((n) => n.id === 'mid'), true);
  assert.equal(engine.activeNotes.some((n) => n.id === 'early'), false);
  assert.equal(engine.lives, 3, 'un seek ne doit pas coûter de vie');
});

test('ChartGenerator : zéro chevauchement par voie, progression réelle entre difficultés', () => {
  const easy = generateChart({ trackId: 'demo', title: 'Electro Dance Mix', bpm: 124, difficulty: 'easy', durationSeconds: 90, startTimeSeconds: 1.5 });
  const normal = generateChart({ trackId: 'demo', title: 'Electro Dance Mix', bpm: 124, difficulty: 'normal', durationSeconds: 90, startTimeSeconds: 1.5 });
  const hard = generateChart({ trackId: 'demo', title: 'Electro Dance Mix', bpm: 124, difficulty: 'hard', durationSeconds: 90, startTimeSeconds: 1.5 });

  assert.ok(easy.notes.length < normal.notes.length, 'Classique doit être plus dense que Détente');
  assert.ok(normal.notes.length < hard.notes.length, 'Expert doit être plus dense que Classique');
  assert.equal(easy.notes.some((n) => n.isChord), false, 'Détente ne doit pas contenir d’accords');
  assert.ok(normal.notes.some((n) => n.isHold), 'Classique doit contenir des notes longues');
  assert.ok(hard.notes.some((n) => n.isChord), 'Expert doit contenir des doubles notes');

  for (const chart of [easy, normal, hard]) {
    const byLane = [[], [], [], []];
    for (const n of chart.notes) byLane[n.lane].push(n);
    for (let lane = 0; lane < 4; lane++) {
      for (let i = 1; i < byLane[lane].length; i++) {
        const prev = byLane[lane][i - 1];
        const curr = byLane[lane][i];
        assert.ok(
          curr.time >= prev.endTime + 0.04,
          `Chevauchement détecté voie ${lane} (${chart.difficulty}): ${prev.endTime} vs ${curr.time}`
        );
      }
    }
  }

  assert.ok(getDifficultyProfile('hard').perfectWindowSec < getDifficultyProfile('easy').perfectWindowSec);
});

test('GameEngine : collisions, appuis dans voie vide ignorés, 3 vies = fin de partie', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700, difficulty: 'normal' });
  engine.loadChart([
    { id: 'm1', time: 1.0, duration: 0, lane: 0 },
    { id: 'm2', time: 2.0, duration: 0, lane: 1 },
    { id: 'm3', time: 3.0, duration: 0, lane: 2 },
  ], 0);
  env.setPlaying(true);
  env.clock.start(0);
  engine.start();

  // Appui dans voie vide -> ignoré (ne coûte pas de vie)
  assert.equal(engine.pressLane(3).type, 'empty');
  assert.equal(engine.lives, 3);

  // Laisse passer 3 notes -> game over
  env.advance(1500);
  engine.step();
  assert.equal(engine.lives, 2);

  env.advance(1000);
  engine.step();
  assert.equal(engine.lives, 1);

  env.advance(1000);
  engine.step();
  assert.equal(engine.lives, 0);
  assert.equal(engine.state, 'ended');
  assert.equal(engine.getAccuracy(), 0);
});

test('parseYouTubeVideoId, estimateTempoFromMetadata et buildChartFromAudioGroups', () => {
  assert.equal(parseYouTubeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=abc'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('https://m.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeVideoId('javascript:alert(1)'), null);
  assert.equal(parseYouTubeVideoId('pas une url'), null);

  const explicit = estimateTempoFromMetadata('Track Test 128 BPM Official Audio');
  assert.equal(explicit.bpm, 128);
  assert.match(explicit.source, /métadonnées/i);

  const fallback = estimateTempoFromMetadata('Piano chill relax session');
  assert.equal(fallback.bpm, 84);
  assert.match(fallback.source, /estimé/i);

  // Tempo estimé depuis des attaques espacées de 0.5s (120 BPM)
  const groups = Array.from({ length: 16 }, (_, i) => ({
    time: 1 + i * 0.5,
    items: [{ band: i % 4, flux: 0.4, duration: i % 5 === 0 ? 0.6 : 0 }],
  }));
  const bpm = estimateTempoFromGroups(groups);
  assert.ok(bpm >= 118 && bpm <= 122, `BPM détecté attendu ~120, obtenu ${bpm}`);
  const audioChart = buildChartFromAudioGroups(groups, { difficulty: 'normal', duration: 12 });
  assert.ok(audioChart.notes.length >= 12);
  assert.equal(audioChart.source, 'local-audio-analysis');
});

test('MusicClock compense la latence matérielle et amortit la dérive via PLL', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 120 });
  env.setPlaying(true);
  env.clock.setHardwareLatency(0.045);
  env.clock.start(1.0);
  env.setMedia(1.0);
  assert.ok(Math.abs(env.clock.getMusicalTime() - 0.955) < 0.001);

  env.clock.setPhaseOffset(0.055);
  assert.ok(Math.abs(env.clock.getMusicalTime() - 0.9) < 0.001);

  // Micro-dérive positive (+60ms) -> driftRate légèrement > 1 mais borné
  env.advance(120);
  env.setMedia(1.18);
  env.clock.tick();
  assert.ok(env.clock.driftRate >= 1.0 && env.clock.driftRate <= 1.025);
});

test('GameEngine.getRecommendedOffsetMs détecte une dérive constante et ignore le bruit', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700, difficulty: 'normal' });
  const notes = Array.from({ length: 12 }, (_, i) => ({
    id: `sync-${i}`,
    time: 2.0 + i * 0.5,
    duration: 0,
    lane: i % 4,
  }));
  engine.loadChart(notes, 0);
  env.setPlaying(true);
  env.clock.start(0);
  engine.start();

  // Simule 10 frappes constamment 48ms en retard (ex. Bluetooth)
  for (let i = 0; i < 10; i++) {
    const tapTime = notes[i].time + 0.048;
    const stepMs = (tapTime - env.getRealMedia()) * 1000;
    env.advance(stepMs);
    engine.step();
    const res = engine.pressLane(notes[i].lane);
    assert.equal(res.type, 'hit');
  }

  const rec = engine.getRecommendedOffsetMs();
  assert.ok(rec !== null, 'une recommandation doit être émise');
  assert.ok(Math.abs(rec.deltaMs - 48) <= 4, `attendu ~+48ms, obtenu ${rec.deltaMs}`);

  // Après correction, la phase +48ms ramène le temps musical sur la note réelle
  env.clock.setPhaseOffset(rec.deltaMs / 1000);
  env.advance(((notes[10].time + 0.048) - env.getRealMedia()) * 1000);
  env.clock.tick();
  assert.ok(Math.abs(env.clock.getMusicalTime() - notes[10].time) < 0.005);

  engine.clearHitOffsets();
  assert.equal(engine.getRecommendedOffsetMs(), null);
});

test('estimateTempoAndPhase détecte conjointement BPM et phase sur un signal décalé', () => {
  const targetBpm = 128;
  const beatSec = 60 / targetBpm;
  const phaseSec = 0.14;
  const groups = Array.from({ length: 32 }, (_, i) => ({
    time: phaseSec + i * beatSec + (i % 4 === 0 ? 0 : 0.004),
    items: [{ band: i % 4 === 0 ? 0 : 2, flux: i % 4 === 0 ? 0.9 : 0.45, duration: 0 }],
  }));

  const est = estimateTempoAndPhase(groups);
  assert.ok(est !== null);
  assert.ok(Math.abs(est.bpm - targetBpm) <= 1, `BPM attendu ~${targetBpm}, obtenu ${est.bpm}`);
  assert.ok(est.confidence > 0.7);
  let phaseDiff = Math.abs(est.phaseSeconds - phaseSec);
  if (phaseDiff > beatSec / 2) phaseDiff = beatSec - phaseDiff;
  assert.ok(phaseDiff < 0.03, `Phase attendue ~${phaseSec}s, obtenu ${est.phaseSeconds}s`);
});

test('calculateCalibratedBpmAndPhase calibre BPM et phase exacte depuis 4 taps YouTube', () => {
  const targetBpm = 115;
  const beatSec = 60 / targetBpm;
  const phase = 0.21;
  const taps = [0, 1, 2, 3].map((i) => 4 * beatSec + phase + i * beatSec);
  const cal = calculateCalibratedBpmAndPhase(taps);
  assert.ok(cal !== null);
  assert.ok(Math.abs(cal.bpm - targetBpm) <= 1, `attendu ${targetBpm}, obtenu ${cal.bpm}`);
  let phaseDiff = Math.abs(cal.phaseSeconds - phase);
  if (phaseDiff > beatSec / 2) phaseDiff = beatSec - phaseDiff;
  assert.ok(phaseDiff < 0.025, `phase attendue ~${phase}, obtenu ${cal.phaseSeconds}`);
});

test('SoundEngine ne gèle pas le temps si AudioContext est suspendue puis se recale au déblocage', () => {
  let perfMs = 1000;
  const listeners = new Map();
  const fakeCtx = {
    state: 'suspended',
    currentTime: 0,
    outputLatency: 0,
    baseLatency: 0,
    destination: {},
    resume: () => Promise.resolve(),
    addEventListener: (ev, cb) => listeners.set(ev, cb),
  };

  const sound = new SoundEngine({
    nowFn: () => perfMs,
    contextFactory: () => fakeCtx,
  });

  sound.startBuiltinTrack(BUILTIN_TRACKS[0]);
  assert.equal(sound.isAudioBlocked(), true);

  // AudioContext suspendue -> currentTime reste figé à 0, mais getBuiltinTime() doit avancer
  perfMs += 1500;
  const tSuspended = sound.getBuiltinTime();
  assert.ok(Math.abs(tSuspended - 1.5) < 0.01, `attendu ~1.5s, obtenu ${tSuspended}`);

  // Déblocage AudioContext -> transition vers running et recalage continu sans saut
  fakeCtx.state = 'running';
  fakeCtx.currentTime = 0.02;
  listeners.get('statechange')?.();
  assert.equal(sound.isAudioBlocked(), false);
  assert.ok(Math.abs(sound.getBuiltinTime() - 1.5) < 0.02, 'pas de saut au déblocage');

  // Ensuite l'horloge suit AudioContext.currentTime
  fakeCtx.currentTime = 0.52;
  assert.ok(Math.abs(sound.getBuiltinTime() - 2.0) < 0.02);
});

function readRuleBlock(css, selector) {
  const idx = css.indexOf(selector);
  assert.ok(idx >= 0, `Sélecteur CSS introuvable : ${selector}`);
  const start = css.indexOf('{', idx);
  const end = css.indexOf('}', start);
  assert.ok(start >= 0 && end > start, `Bloc CSS invalide pour : ${selector}`);
  return css.slice(start + 1, end);
}

function readPercentProp(block, prop) {
  const match = block.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([0-9.]+)%`, 'm'));
  assert.ok(match, `Propriété ${prop} (%) introuvable dans : ${block}`);
  return Number(match[1]);
}

function readPxProp(block, prop) {
  const match = block.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([0-9.]+)px`, 'm'));
  assert.ok(match, `Propriété ${prop} (px) introuvable dans : ${block}`);
  return Number(match[1]);
}

test('CSS mobile : 4 voies égales, couleurs distinctes, grandes tuiles Classic et Pulse Rings sans clipping', () => {
  const css = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const storageJs = fs.readFileSync(new URL('../js/storage.js', import.meta.url), 'utf8');
  const swJs = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

  // 4 voies égales & zones tactiles alignées plein plateau
  assert.match(readRuleBlock(css, '.lanes-bg'), /grid-template-columns\s*:\s*repeat\(4,\s*1fr\)/);
  assert.match(readRuleBlock(css, '.touch-grid'), /grid-template-columns\s*:\s*repeat\(4,\s*1fr\)/);
  assert.match(readRuleBlock(css, '.tile {'), /width\s*:\s*25%/);
  for (let lane = 0; lane < 4; lane++) {
    assert.ok(css.includes(`.tile[data-lane="${lane}"]`), `Couleur dédiée manquante pour voie ${lane}`);
    assert.ok(css.includes(`--lane-${lane}:`), `Token --lane-${lane} manquant`);
  }

  // Classic : losange spécial et barre/têtes hold nettement agrandis
  assert.ok(readPxProp(readRuleBlock(css, '.tile-special::after'), 'width') >= 24);
  assert.ok(readPxProp(readRuleBlock(css, '.tile-hold .hold-track'), 'width') >= 16);
  assert.ok(readPxProp(readRuleBlock(css, '.tile-hold .hold-head'), 'height') >= 22);
  assert.ok(readPxProp(readRuleBlock(css, '.tile-hold .hold-tail'), 'height') >= 16);

  // Pulse Rings : 75–90 % de la largeur de voie, sans scale() réducteur ni overflow: hidden
  const pulseTile = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile {');
  const ringBody = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile .ring-body');
  const ringCore = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile .ring-core');
  const specialRing = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile-special .ring-body');
  const pulseHold = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile-hold {');
  const pulseTrack = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile-hold .hold-track');
  const pulseHead = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile-hold .hold-head {');
  const pulseTail = readRuleBlock(css, '.stage[data-tile-style="pulse"] .tile-hold .hold-tail');

  assert.match(pulseTile, /overflow\s*:\s*visible/);
  assert.match(pulseHold, /overflow\s*:\s*visible/);

  const ringPct = readPercentProp(ringBody, 'width');
  const specialPct = readPercentProp(specialRing, 'width');
  const corePct = readPercentProp(ringCore, 'width');
  const trackPct = readPercentProp(pulseTrack, 'width');
  const headPct = readPercentProp(pulseHead, 'width');
  const tailPct = readPercentProp(pulseTail, 'width');

  assert.ok(ringPct >= 75 && ringPct <= 90, `ring-body width hors cible 75-90% (${ringPct}%)`);
  assert.ok(specialPct >= 75 && specialPct <= 90, `special ring width hors cible 75-90% (${specialPct}%)`);
  assert.ok(corePct >= 40 && corePct <= 60, `ring-core proportion trop faible (${corePct}%)`);
  assert.ok(trackPct >= 28 && trackPct <= 50, `hold-track trop fin (${trackPct}%)`);
  assert.ok(headPct >= 75 && headPct <= 90, `hold-head hors cible (${headPct}%)`);
  assert.ok(tailPct >= 60 && tailPct <= 85, `hold-tail hors cible (${tailPct}%)`);

  for (const blk of [ringBody, ringCore, specialRing, pulseHead, pulseTail]) {
    assert.ok(!/scale\s*\(/.test(blk), 'Aucun transform scale() ne doit réduire la taille visible');
  }

  // Vérification géométrique simulée sur 4 largeurs d'iPhone (zéro débordement inter-voies)
  for (const vpWidth of [320, 375, 390, 430]) {
    const laneWidth = vpWidth / 4;
    const ringPx = laneWidth * (ringPct / 100);
    const corePx = ringPx * (corePct / 100);
    const headPx = laneWidth * (headPct / 100);
    const tailPx = laneWidth * (tailPct / 100);
    const trackPx = laneWidth * (trackPct / 100);
    const clearance = (laneWidth - ringPx) / 2;

    assert.ok(ringPx >= 60 && ringPx < laneWidth, `iPhone ${vpWidth}px: anneau invalide (${ringPx}px)`);
    assert.ok(corePx >= 26, `iPhone ${vpWidth}px: cercle intérieur trop petit (${corePx}px)`);
    assert.ok(headPx >= 60 && headPx < laneWidth, `iPhone ${vpWidth}px: tête hold invalide (${headPx}px)`);
    assert.ok(tailPx >= 50 && tailPx < laneWidth, `iPhone ${vpWidth}px: fin hold invalide (${tailPx}px)`);
    assert.ok(trackPx >= 24, `iPhone ${vpWidth}px: barre hold trop fine (${trackPx}px)`);
    assert.ok(clearance >= 4, `iPhone ${vpWidth}px: marge latérale insuffisante (${clearance}px)`);
  }

  // Réglage Classic / Pulse Rings, DOM elements et cache SW incrémenté
  assert.ok(html.includes('id="tileStyleControl"'));
  assert.ok(html.includes('data-value="classic"') && html.includes('data-value="pulse"'));
  assert.ok(storageJs.includes('tileStyle'));
  assert.ok(appJs.includes('hold-tail') && appJs.includes('ring-body') && appJs.includes('ring-core'));
  const cacheMatch = swJs.match(/music-tiles-shell-v(\d+)/);
  assert.ok(cacheMatch && Number(cacheMatch[1]) >= 35, `Cache SW doit être >= v35, trouvé ${swJs.split('\n')[0]}`);
});
