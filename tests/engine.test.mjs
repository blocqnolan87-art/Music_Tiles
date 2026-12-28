import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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
import { fitBeatGrid } from '../js/beat-grid.js';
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

test('GameEngine tolère une métadonnée source absente lors du démarrage d’une note longue', () => {
  const env = createVirtualEnv();
  const engine = new GameEngine({ clock: env.clock });
  engine.loadChart([{ id: 'hold', time: 1, duration: 0.8, lane: 2 }]);
  env.setPlaying(true);
  env.setMedia(1);
  env.clock.start(1);
  engine.start();
  engine.step();

  assert.doesNotThrow(() => {
    assert.equal(engine.pressLane(2, null, null).type, 'hold-start');
  });
  const hold = engine.activeNotes.find((note) => note.id === 'hold');
  assert.equal(hold.holdState, HOLD_STATES.ACTIVE);
  assert.equal(hold.holdPointerId, null);
  assert.equal(hold.holdInputKey, null);
});

test('GameEngine ignore les indices de voie non entiers sans modifier les entrées actives', () => {
  const env = createVirtualEnv();
  const engine = new GameEngine({ clock: env.clock });
  engine.loadChart([{ id: 'tap', time: 1, duration: 0, lane: 1 }]);
  env.setPlaying(true);
  env.clock.start(0);
  engine.start();

  for (const lane of [NaN, Infinity, -0.5, 1.5, '1', null]) {
    assert.equal(engine.pressLane(lane).type, 'ignored');
    assert.equal(engine.releaseLane(lane).type, 'ignored');
  }
  assert.equal(engine.heldLanes.size, 0);
  assert.equal(engine.lives, 3);
  assert.equal(engine.score, 0);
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

test('MusicClock continue d’interpoler au-delà de 600 ms entre deux mesures YouTube', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 5000 });
  env.setPlaying(true);
  env.clock.start(0);

  env.advance(900);
  const interpolated = env.clock.tick().musicalTime;
  assert.ok(Math.abs(interpolated - 0.9) < 0.01, `l’horloge ne doit pas geler à 600 ms : ${interpolated}`);

  // Quand YouTube publie enfin une nouvelle mesure cohérente, pas de retour arrière.
  env.setMedia(0.91);
  const caughtUp = env.clock.tick().musicalTime;
  assert.ok(caughtUp >= interpolated, `l’horloge ne doit pas reculer : ${interpolated} -> ${caughtUp}`);
  assert.ok(Math.abs(caughtUp - 0.91) < 0.02);
});

test('MusicClock continue de figer explicitement le temps pendant un vrai buffering', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 5000 });
  env.setPlaying(true);
  env.clock.start(0);
  env.advance(850);
  env.clock.tick();
  env.clock.buffer();
  const frozen = env.clock.getMusicalTime();

  env.advance(2000);
  assert.ok(Math.abs(env.clock.getMusicalTime() - frozen) < 0.001);
  assert.ok(Math.abs(env.clock.tick().musicalTime - frozen) < 0.001);
});

test('buildChartFromAudioGroups ignore les groupes mal formés sans produire de voie ou temps invalides', () => {
  const groups = [
    null,
    { time: Number.NaN, items: [{ band: 0, flux: 1, duration: 0 }] },
    { time: 0.5, items: null },
    { time: 1, items: [{ band: 1, flux: Number.NaN, duration: 0 }] },
    { time: 1.5, items: [{ band: 8, flux: 0.8, duration: 0.5 }] },
    { time: 2, items: [{ band: 2, flux: 0.7, duration: 0.4 }] },
  ];

  const chart = buildChartFromAudioGroups(groups, {
    difficulty: 'normal',
    duration: Number.NaN,
    startTimeSeconds: Number.NaN,
    laneProfiles: [[99, -1, 8, 2]],
  });

  assert.equal(chart.durationSeconds, 120);
  assert.ok(chart.notes.length >= 1);
  for (const note of chart.notes) {
    assert.ok(Number.isFinite(note.time));
    assert.ok(Number.isFinite(note.endTime));
    assert.ok(note.lane >= 0 && note.lane < 4);
    assert.ok(Number.isInteger(note.lane));
  }
  assert.deepEqual(buildChartFromAudioGroups(null).notes, []);
});


test('buildChartFromAudioGroups respecte la fin du fichier et tronque les notes longues', () => {
  const chart = buildChartFromAudioGroups([
    { time: 3.5, items: [{ band: 0, flux: 1, duration: 2 }] },
    { time: 3.9, items: [{ band: 1, flux: 0.9, duration: 1 }] },
    { time: 4, items: [{ band: 2, flux: 0.8, duration: 1 }] },
    { time: 5, items: [{ band: 3, flux: 0.7, duration: 1 }] },
  ], { difficulty: 'normal', duration: 4 });

  assert.equal(chart.notes.length, 2, 'les attaques à la fin ou après le fichier sont exclues');
  const [longNote, edgeNote] = chart.notes;
  assert.equal(longNote.isHold, true);
  assert.ok(Math.abs(longNote.endTime - 4) < 0.0001, 'la note longue doit finir avec le fichier');
  assert.equal(edgeNote.isHold, false, 'un reliquat trop court ne doit pas devenir une note longue');
  assert.ok(edgeNote.endTime <= 4, 'aucune note ne doit dépasser la durée du morceau');
  for (const note of chart.notes) {
    assert.ok(note.time < chart.durationSeconds);
    assert.ok(note.endTime <= chart.durationSeconds);
  }
});


test('generateChart ne laisse jamais une note longue dépasser la durée audio', () => {
  for (const durationSeconds of [8, 17.3, 61]) {
    for (const difficulty of ['easy', 'normal', 'hard']) {
      const chart = generateChart({
        trackId: `boundary-${durationSeconds}`,
        title: 'Electro boundary test',
        bpm: 128,
        difficulty,
        durationSeconds,
      });
      assert.equal(chart.durationSeconds, durationSeconds);
      assert.ok(chart.notes.length > 0);
      for (const note of chart.notes) {
        assert.ok(note.time < durationSeconds, `attaque hors durée: ${note.time}`);
        assert.ok(note.endTime <= durationSeconds + 0.0001,
          `note ${note.id} dépasse ${durationSeconds}s: ${note.endTime}`);
        if (note.isHold) assert.ok(note.duration >= 0.22);
      }
    }
  }

  const fallback = generateChart({ durationSeconds: Number.NaN, startTimeSeconds: Number.NaN });
  assert.equal(fallback.durationSeconds, 180);
  assert.ok(fallback.notes.every((note) => Number.isFinite(note.time) && Number.isFinite(note.endTime)));
});


test('GameEngine.loadChart ignore les notes mal formées sans casser les notes valides', () => {
  const env = createVirtualEnv({ steppedIntervalMs: 16 });
  const engine = new GameEngine({ clock: env.clock, stageHeight: 700 });
  engine.loadChart([
    null,
    { id: 'bad-time', time: Number.NaN, lane: 0, duration: 0 },
    { id: 'bad-lane', time: 1, lane: 4, duration: 0 },
    { id: 'fractional-lane', time: 1.5, lane: 1.5, duration: 0 },
    { id: 'negative-duration', time: 2, lane: 1, duration: -1 },
    { id: 'valid-tap', time: 2.5, lane: 2, duration: 0 },
    { id: 'valid-hold', time: 3, lane: 3, duration: 1 },
  ], Number.NaN);

  assert.deepEqual(engine.chart.map((note) => note.id), ['valid-tap', 'valid-hold']);
  assert.equal(engine.chart[1].isHold, true);
  assert.equal(engine.chart[1].endTime, 4);
  assert.doesNotThrow(() => engine.loadChart(null, Number.NaN));
  assert.deepEqual(engine.chart, []);
});


test('fitBeatGrid calibre un tempo stable à partir de huit taps', () => {
  const taps = Array.from({ length: 8 }, (_, i) => 2 + i * 0.5);
  const grid = fitBeatGrid(taps);
  assert.ok(grid);
  assert.equal(grid.bpm, 120);
  assert.equal(grid.start, 2);
});

test('fitBeatGrid tolère un tap isolé légèrement imprécis', () => {
  const taps = [1, 1.5, 2.01, 2.5, 3, 3.5, 4, 4.5];
  const grid = fitBeatGrid(taps);
  assert.ok(grid);
  assert.ok(Math.abs(grid.bpm - 120) <= 2);
});

test('fitBeatGrid refuse les séquences trop courtes ou irrégulières', () => {
  assert.equal(fitBeatGrid([1, 1.5, 2]), null);
  assert.equal(fitBeatGrid([1, 1.5, 3, 3.5, 5, 5.5, 7, 7.5]), null);
  assert.equal(fitBeatGrid([1, 1, 1, 1, 1, 1, 1, 1]), null);
});

test('fitBeatGrid valide les bornes de tempo et les entrées mal formées', () => {
  assert.equal(fitBeatGrid([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75]), null, 'tempo > 220 BPM refusé');
  assert.equal(fitBeatGrid([0, 1.1, 2.2, 3.3, 4.4, 5.5, 6.6, 7.7]), null, 'tempo < 60 BPM refusé');
  assert.equal(fitBeatGrid([0, 0.5, 1, 1.5, 2, 2.5, 3, Number.NaN]), null);
  assert.equal(fitBeatGrid([0, 0.5, 1, 1.5, 2, 2.5, 3, 2.9]), null, 'taps non monotones refusés');
});


test('application imports exist and are included in the offline shell', async () => {
  const appSource = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const serviceWorker = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  const imports = [...appSource.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)].map((match) => match[1]);

  assert.ok(imports.length > 0, 'the app should expose its local module imports');
  for (const specifier of imports) {
    const moduleUrl = new URL(specifier, new URL('../js/app.js', import.meta.url));
    await assert.doesNotReject(
      readFile(moduleUrl),
      `missing application module: ${specifier}`,
    );
    if (specifier.endsWith('.js')) {
      const cachePath = `./js/${specifier.slice(2)}`;
      assert.ok(serviceWorker.includes(`'${cachePath}'`), `offline shell missing ${cachePath}`);
    }
  }
});


test('Pulse Rings est proposé, persistant et appliqué sans modifier les notes longues', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const storage = await readFile(new URL('../js/storage.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(html, /id="tileSkinControl"/);
  assert.match(html, /data-value="pulse-rings"/);
  assert.match(storage, /tileSkin: 'pulse-rings'/);
  assert.match(storage, /\['classic', 'pulse-rings'\]/);
  assert.match(app, /els\.tilesLayer\.dataset\.tileSkin = settings\.tileSkin/);
  assert.match(app, /el\.className = 'tile tile-hold'/);
  assert.match(app, /track\.className = 'hold-track'/);
  assert.match(css, /\.tiles-layer\[data-tile-skin="pulse-rings"\] \.tile-hold \.hold-track/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});


test('HoldManager : aucun score si le joueur relâche avant la fin, même à 99%', () => {
  const note = initHoldNote({ id: 'early-release', time: 1, duration: 1, lane: 0 });
  startHold(note, 1.99);
  const result = releaseHold(note, 1.99, RELEASE_TOLERANCES.lenient);
  assert.equal(result.success, false);
  assert.equal(result.reason, 'Relâché trop tôt');
  assert.equal(note.holdState, HOLD_STATES.FAILED);
});

test('HoldManager : un maintien complet est validé à la fin ou légèrement après', () => {
  for (const releaseTime of [2, 2.1, 2.3]) {
    const note = initHoldNote({ id: 'complete-release', time: 1, duration: 1, lane: 0 });
    startHold(note, 1);
    const result = releaseHold(note, releaseTime, RELEASE_TOLERANCES.normal);
    assert.equal(result.success, true);
    assert.equal(note.holdState, HOLD_STATES.COMPLETED);
  }
});
