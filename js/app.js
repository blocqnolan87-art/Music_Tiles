/**
 * Music Tiles — Orchestrateur UI léger.
 * Relie les vues mobiles/desktop, les entrées tactiles/clavier, le lecteur YouTube,
 * l'analyse audio locale, l'horloge musicale interpolée et le moteur de jeu.
 */
import { MusicClock } from './music-clock.js';
import {
  generateChart,
  buildChartFromAudioGroups,
  estimateTempoFromMetadata,
} from './chart-generator.js';
import { HOLD_STATES } from './hold-manager.js';
import { GameEngine } from './game-engine.js';
import {
  getGlobalBest,
  getTrackBest,
  saveScore,
  getTrackCalibration,
  saveTrackCalibration,
  loadSettings,
  saveSettings,
} from './storage.js';
import { YouTubeController, parseYouTubeVideoId } from './youtube-controller.js';
import { fitBeatGrid } from './beat-grid.js';
import {
  BUILTIN_TRACKS,
  SoundEngine,
  LocalBufferPlayer,
  analyzeLocalAudioFile,
  calculateCalibratedBpmAndPhase,
} from './audio-analyzer.js';

const $ = (id) => document.getElementById(id);
const YOUTUBE_API_KEY_STORAGE = 'musicTilesYouTubeKeyV1';

const els = {
  shell: $('appShell'),
  viewHome: $('viewHome'),
  viewPlaying: $('viewPlaying'),
  openSettingsHome: $('openSettingsHome'),
  searchForm: $('searchForm'),
  searchInput: $('searchInput'),
  searchBtn: $('searchBtn'),
  searchStatus: $('searchStatus'),
  youtubeApiKey: $('youtubeApiKey'),
  saveYoutubeApiKey: $('saveYoutubeApiKey'),
  clearYoutubeApiKey: $('clearYoutubeApiKey'),
  listHeading: $('listHeading'),
  trackList: $('trackList'),
  quickAudioInput: $('quickAudioInput'),
  selectedThumb: $('selectedThumb'),
  selectedThumbWrap: $('selectedThumbWrap'),
  selectedTitle: $('selectedTitle'),
  selectedSub: $('selectedSub'),
  homeGlobalBest: $('homeGlobalBest'),
  playBtn: $('playBtn'),

  gameLayout: $('gameLayout'),
  videoPane: $('videoPane'),
  playingTitle: $('playingTitle'),
  playingMeta: $('playingMeta'),
  hudScore: $('hudScore'),
  hudCombo: $('hudCombo'),
  hudLives: $('hudLives'),
  pauseBtn: $('pauseBtn'),
  stage: $('stage'),
  tilesLayer: $('tilesLayer'),
  hitLine: $('hitLine'),
  judgement: $('judgement'),
  touchGrid: $('touchGrid'),
  stageBanner: $('stageBanner'),
  stageBannerText: $('stageBannerText'),
  stageBannerBtn: $('stageBannerBtn'),

  pauseOverlay: $('pauseOverlay'),
  pauseSub: $('pauseSub'),
  nudgeMinusBtn: $('nudgeMinusBtn'),
  nudgePlusBtn: $('nudgePlusBtn'),
  pausePhaseVal: $('pausePhaseVal'),
  pauseAutoFixBtn: $('pauseAutoFixBtn'),
  resumeBtn: $('resumeBtn'),
  pauseRestartBtn: $('pauseRestartBtn'),
  pauseSettingsBtn: $('pauseSettingsBtn'),
  pauseQuitBtn: $('pauseQuitBtn'),

  endOverlay: $('endOverlay'),
  endTitle: $('endTitle'),
  endReason: $('endReason'),
  endScore: $('endScore'),
  endRecordNote: $('endRecordNote'),
  endAccuracy: $('endAccuracy'),
  endMaxCombo: $('endMaxCombo'),
  endBest: $('endBest'),
  endAutoFixBtn: $('endAutoFixBtn'),
  replayBtn: $('replayBtn'),
  changeSongBtn: $('changeSongBtn'),

  settingsSheet: $('settingsSheet'),
  closeSettings: $('closeSettings'),
  difficultyControl: $('difficultyControl'),
  speedControl: $('speedControl'),
  holdTolControl: $('holdTolControl'),
  tileSkinControl: $('tileSkinControl'),
  bpmInput: $('bpmInput'),
  bpmSourceText: $('bpmSourceText'),
  tapTempoBtn: $('tapTempoBtn'),
  tapStatus: $('tapStatus'),
  phaseSlider: $('phaseSlider'),
  phaseValue: $('phaseValue'),
  latencyToggleBtn: $('latencyToggleBtn'),
  latencyTapBtn: $('latencyTapBtn'),
  metroDot: $('metroDot'),
  latencyTapLabel: $('latencyTapLabel'),
  latencyStatus: $('latencyStatus'),
  sfxToggle: $('sfxToggle'),
  sfxStatusNote: $('sfxStatusNote'),
  testSoundBtn: $('testSoundBtn'),
  settingsAudioInput: $('settingsAudioInput'),
  audioAnalysisNote: $('audioAnalysisNote'),

  localAudio: $('localAudioEl'),
};

const settings = loadSettings();
const sound = new SoundEngine();
sound.setEnabled(settings.soundFx);

let selectedTrack = BUILTIN_TRACKS[0];
let activeBpm = selectedTrack.bpm;
let activeBpmSource = 'exact (piste intégrée)';
let localAudioUrl = '';
let localAudioAnalysis = null;
let localBufferPlayer = null;
let usingLocalHtmlFallback = false;
let audioUnlockCheckTimer = 0;
let bannerKind = 'info';
let waitingForPlayback = false;
let gameMode = 'idle'; // 'idle' | 'playing' | 'paused' | 'ended'
let rafId = 0;
let judgementTimer = 0;
let tapTimes = [];
let tapMediaTimes = [];
let latencySamples = [];
let detectedBeatPhaseSec = 0;
let tileNodes = new Map(); // note.id -> HTMLElement
const activePointers = new Map(); // pointerId -> lane
const laneBgEls = Array.from(document.querySelectorAll('.lane-bg'));
const heartEls = Array.from(document.querySelectorAll('.life-heart'));

sound.onStateChange = (state) => {
  if (state === 'running' && bannerKind === 'audio') {
    hideBanner();
  }
};

const clock = new MusicClock({
  phaseOffsetSeconds: settings.phaseMs / 1000,
  mediaTimeFn: () => readActiveMediaTime(),
});

const engine = new GameEngine({
  clock,
  difficulty: settings.difficulty,
  scrollSpeed: settings.scrollSpeed,
  releaseToleranceMode: settings.releaseTolerance,
});

const yt = new YouTubeController({
  containerId: 'ytPlayerMount',
  callbacks: {
    onReady: () => {
      if (selectedTrack?.source === 'youtube' && gameMode === 'playing' && waitingForPlayback) {
        yt.loadAndPlay(selectedTrack.videoId, 0);
      }
    },
    onPlaying: (t) => {
      if (selectedTrack?.source !== 'youtube' || gameMode === 'idle' || gameMode === 'ended') return;
      if (waitingForPlayback) {
        beginSyncedPlayback(t);
      } else if (gameMode === 'paused' || engine.state === 'buffering') {
        clock.resume(t);
        engine.resume();
        gameMode = 'playing';
        hideBanner();
        els.pauseOverlay.hidden = true;
        startLoop();
      }
    },
    onPaused: (t) => {
      if (selectedTrack?.source !== 'youtube' || gameMode !== 'playing' || waitingForPlayback) return;
      clock.pause(t);
      engine.pause();
      gameMode = 'paused';
      stopLoop();
      showPauseOverlay();
    },
    onBuffering: () => {
      if (selectedTrack?.source !== 'youtube' || gameMode !== 'playing' || waitingForPlayback) return;
      clock.buffer();
      engine.buffer();
      showBanner('Mise en mémoire tampon…');
    },
    onEnded: () => {
      if (selectedTrack?.source === 'youtube' && (gameMode === 'playing' || gameMode === 'paused' || waitingForPlayback)) {
        finishGame('Morceau terminé');
      }
    },
    onRateLocked: () => {
      showBanner('Vitesse verrouillée à 1×');
      setTimeout(hideBanner, 1800);
    },
    onError: (msg) => {
      if (gameMode === 'playing' || waitingForPlayback) {
        finishGame(msg);
      } else {
        setSearchStatus(msg);
      }
    },
  },
});

function readActiveMediaTime() {
  if (!selectedTrack) return 0;
  if (selectedTrack.source === 'youtube') return yt.getCurrentTime();
  if (selectedTrack.source === 'local') {
    if (localBufferPlayer && !usingLocalHtmlFallback) return localBufferPlayer.getCurrentTime();
    return Math.max(0, Number(els.localAudio.currentTime) || 0);
  }
  if (selectedTrack.source === 'builtin') return sound.getBuiltinTime();
  return 0;
}

function formatPhaseMs(ms) {
  const val = Math.round(Number(ms) || 0);
  return `${val > 0 ? '+' : ''}${val} ms`;
}

function applyPhaseMs(ms) {
  const clamped = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
  settings.phaseMs = clamped;
  clock.setPhaseOffset(clamped / 1000);
  els.phaseSlider.value = String(clamped);
  els.phaseValue.textContent = formatPhaseMs(clamped);
  els.pausePhaseVal.textContent = formatPhaseMs(clamped);
  saveSettings({ phaseMs: clamped });
  if (selectedTrack) {
    saveTrackCalibration(selectedTrack.id, { bpm: activeBpm, phaseMs: clamped, source: activeBpmSource });
  }
}

function formatScore(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString('fr-FR');
}

function setSearchStatus(msg) {
  els.searchStatus.textContent = msg || '';
}

function showBanner(text, { actionLabel = '', kind = 'info' } = {}) {
  bannerKind = kind;
  els.stageBannerText.textContent = text;
  if (actionLabel) {
    els.stageBannerBtn.textContent = actionLabel;
    els.stageBannerBtn.hidden = false;
    els.stageBanner.classList.add('is-actionable');
  } else {
    els.stageBannerBtn.hidden = true;
    els.stageBanner.classList.remove('is-actionable');
  }
  els.stageBanner.hidden = false;
}

function hideBanner() {
  bannerKind = 'info';
  els.stageBanner.hidden = true;
  els.stageBannerBtn.hidden = true;
  els.stageBanner.classList.remove('is-actionable');
}

function scheduleAudioUnlockBannerCheck() {
  clearTimeout(audioUnlockCheckTimer);
  audioUnlockCheckTimer = window.setTimeout(() => {
    if (gameMode === 'playing' && !waitingForPlayback && selectedTrack?.source === 'builtin' && sound.isAudioBlocked()) {
      showBanner('Son bloqué par le navigateur', { actionLabel: 'Activer', kind: 'audio' });
    }
  }, 260);
}

function setSegmentedActive(container, value) {
  container.querySelectorAll('button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.value === value));
  });
}

function syncSettingsUI() {
  setSegmentedActive(els.difficultyControl, settings.difficulty);
  setSegmentedActive(els.speedControl, settings.scrollSpeed);
  setSegmentedActive(els.holdTolControl, settings.releaseTolerance);
  setSegmentedActive(els.tileSkinControl, settings.tileSkin);
  els.tilesLayer.dataset.tileSkin = settings.tileSkin;
  els.bpmInput.value = String(Math.round(activeBpm));
  els.bpmSourceText.textContent = activeBpmSource;
  els.phaseSlider.value = String(settings.phaseMs);
  els.phaseValue.textContent = formatPhaseMs(settings.phaseMs);
  els.pausePhaseVal.textContent = formatPhaseMs(settings.phaseMs);
  els.sfxToggle.setAttribute('aria-pressed', String(settings.soundFx));
  els.sfxToggle.textContent = settings.soundFx ? 'Activés' : 'Coupés';
}

function updateSelectedUI() {
  if (!selectedTrack) {
    els.selectedTitle.textContent = 'Choisis un morceau';
    els.selectedSub.textContent = `Record global · ${formatScore(getGlobalBest())}`;
    els.selectedThumb.hidden = true;
    els.playBtn.disabled = true;
    return;
  }

  els.selectedTitle.textContent = selectedTrack.title;
  const best = getTrackBest(selectedTrack.id);
  const subParts = [selectedTrack.channel];
  if (best > 0) subParts.push(`Record ${formatScore(best)}`);
  els.selectedSub.textContent = subParts.join(' · ');

  if (selectedTrack.thumbnail) {
    els.selectedThumb.src = selectedTrack.thumbnail;
    els.selectedThumb.alt = '';
    els.selectedThumb.hidden = false;
  } else {
    els.selectedThumb.hidden = true;
    els.selectedThumb.removeAttribute('src');
  }
  els.playBtn.disabled = false;
}

function renderTrackList(items, heading) {
  els.listHeading.textContent = heading;
  els.trackList.replaceChildren();

  for (const track of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'track-item';
    btn.dataset.selected = String(selectedTrack?.id === track.id);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'track-thumb';
    if (track.thumbnail) {
      const img = document.createElement('img');
      img.src = track.thumbnail;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => { img.remove(); });
      thumbWrap.appendChild(img);
    } else {
      thumbWrap.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>';
    }

    const info = document.createElement('div');
    info.className = 'track-info';
    const title = document.createElement('p');
    title.className = 'track-title';
    title.textContent = track.title;
    const sub = document.createElement('p');
    sub.className = 'track-sub';
    sub.textContent = track.channel;
    info.append(title, sub);

    const bestEl = document.createElement('span');
    bestEl.className = 'track-best';
    const best = getTrackBest(track.id);
    bestEl.textContent = best > 0 ? formatScore(best) : '';

    btn.append(thumbWrap, info, bestEl);
    btn.addEventListener('click', () => selectTrack(track));
    els.trackList.appendChild(btn);
  }
}

let currentDisplayedTracks = [...BUILTIN_TRACKS];
let currentListHeading = 'Essai immédiat';

function selectTrack(track) {
  selectedTrack = track;
  const savedCal = getTrackCalibration(track.id);

  if (track.source === 'builtin') {
    activeBpm = savedCal?.bpm ?? track.bpm;
    activeBpmSource = savedCal ? 'calibré' : 'exact (intégré)';
  } else if (track.source === 'local') {
    activeBpm = savedCal?.bpm ?? track.bpm ?? 120;
    activeBpmSource = savedCal ? 'calibré' : (track.detectedBpm ? 'détecté (audio local)' : 'manuel');
  } else {
    const est = estimateTempoFromMetadata(`${track.title} ${track.channel}`);
    activeBpm = savedCal?.bpm ?? est.bpm;
    activeBpmSource = savedCal ? 'calibré' : est.source;
    yt.cueVideo(track.videoId);
    enrichYouTubeMetadata(track.videoId);
  }

  if (savedCal && Number.isFinite(savedCal.phaseMs)) {
    settings.phaseMs = savedCal.phaseMs;
    clock.setPhaseOffset(settings.phaseMs / 1000);
  }

  syncSettingsUI();
  updateSelectedUI();
  renderTrackList(currentDisplayedTracks, currentListHeading);
}

async function enrichYouTubeMetadata(videoId) {
  try {
    let data = null;
    try {
      const res = await fetch(`/api/youtube/video?id=${encodeURIComponent(videoId)}`);
      if (res.ok) data = await res.json();
    } catch {
      // Static hosting: use the browser key fallback below.
    }
    if (!data) {
      const apiKey = localStorage.getItem(YOUTUBE_API_KEY_STORAGE)?.trim();
      if (!apiKey) return;
      const url = new URL('https://youtube.googleapis.com/youtube/v3/videos');
      url.search = new URLSearchParams({ part: 'snippet', id: videoId, key: apiKey }).toString();
      const res = await fetch(url.toString());
      const payload = await res.json();
      const snippet = payload?.items?.[0]?.snippet;
      if (!res.ok || !snippet) return;
      data = {
        title: snippet.title,
        channel: snippet.channelTitle || 'YouTube',
        thumbnail: snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url || '',
        tags: snippet.tags || [],
        description: snippet.description || '',
      };
    }
    if (selectedTrack?.videoId !== videoId) return;
    const savedCal = getTrackCalibration(selectedTrack.id);
    if (!savedCal) {
      const est = estimateTempoFromMetadata(`${data.title} ${(data.tags || []).join(' ')} ${data.description || ''}`);
      activeBpm = est.bpm;
      activeBpmSource = est.source;
      syncSettingsUI();
    }
    if (data.title && selectedTrack.title.startsWith('Vidéo YouTube')) {
      selectedTrack.title = data.title;
      selectedTrack.channel = data.channel || 'YouTube';
      selectedTrack.thumbnail = data.thumbnail || selectedTrack.thumbnail;
      updateSelectedUI();
    }
  } catch {
    /* ignore */
  }
}

async function handleSearchSubmit(event) {
  event.preventDefault();
  const raw = els.searchInput.value.trim();
  if (!raw) {
    currentDisplayedTracks = [...BUILTIN_TRACKS];
    currentListHeading = 'Essai immédiat';
    renderTrackList(currentDisplayedTracks, currentListHeading);
    setSearchStatus('');
    return;
  }

  // Support direct d'un lien YouTube ou d'un identifiant 11 caractères (sans clé API requise)
  const directId = parseYouTubeVideoId(raw);
  if (directId) {
    const ytTrack = {
      id: `yt:${directId}`,
      videoId: directId,
      title: `Vidéo YouTube (${directId})`,
      channel: 'YouTube · lien direct',
      thumbnail: `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`,
      source: 'youtube',
    };
    currentDisplayedTracks = [ytTrack, ...BUILTIN_TRACKS];
    currentListHeading = 'Lien YouTube détecté';
    selectTrack(ytTrack);
    setSearchStatus('Vidéo chargée. Appuie sur JOUER.');
    return;
  }

  els.searchBtn.disabled = true;
  setSearchStatus('Recherche en cours…');
  try {
    let data = null;
    // Le proxy fonctionne sur un hébergement Node ; GitHub Pages utilise le fallback navigateur.
    try {
      const proxy = await fetch(`/api/youtube/search?q=${encodeURIComponent(raw)}`);
      if (proxy.ok) {
        const payload = await proxy.json().catch(() => null);
        if (payload?.items) data = payload;
      }
      // Sur GitHub Pages, la route API n'existe pas : toutes les réponses non valides
      // doivent laisser passer le fallback YouTube direct dans le navigateur.
    } catch {
      data = null;
    }

    if (!data) {
      const apiKey = localStorage.getItem(YOUTUBE_API_KEY_STORAGE)?.trim();
      if (!apiKey) {
        els.settingsSheet.hidden = false;
        setSearchStatus('Ajoute ta clé YouTube dans Réglages pour rechercher par titre ou artiste.');
        return;
      }
      const url = new URL('https://youtube.googleapis.com/youtube/v3/search');
      url.search = new URLSearchParams({
        part: 'snippet', q: raw, type: 'video', maxResults: '12',
        videoEmbeddable: 'true', videoSyndicated: 'true',
        safeSearch: 'moderate', relevanceLanguage: 'fr', key: apiKey,
      }).toString();
      let response;
      try {
        response = await fetch(url.toString());
      } catch {
        throw new Error('Safari ne parvient pas à joindre l’API YouTube. Vérifie la connexion et les restrictions de ta clé API.');
      }
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reason = payload?.error?.errors?.[0]?.reason;
        throw new Error(reason === 'quotaExceeded'
          ? 'Quota YouTube atteint pour aujourd’hui.'
          : reason === 'keyInvalid'
            ? 'Clé API invalide. Vérifie la clé Google Cloud.'
            : reason === 'ipRefererBlocked'
              ? 'Clé API bloquée : autorise le référent https://blocqnolan87-art.github.io/* dans Google Cloud.'
              : payload?.error?.message || `Erreur YouTube ${response.status}`);
      }
      data = {
        items: (payload.items || []).map((item) => ({
          id: item.id?.videoId,
          title: item.snippet?.title,
          channel: item.snippet?.channelTitle || 'YouTube',
          thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
        })),
      };
    }
    const items = (data.items || []).filter((item) => item.id).map((item) => ({
      id: `yt:${item.id}`,
      videoId: item.id,
      title: item.title,
      channel: item.channel,
      thumbnail: item.thumbnail,
      source: 'youtube',
    }));
    if (!items.length) {
      setSearchStatus('Aucun résultat. Essaie un autre titre ou colle un lien YouTube.');
      return;
    }
    currentDisplayedTracks = items;
    currentListHeading = `${items.length} résultats YouTube`;
    renderTrackList(items, currentListHeading);
    setSearchStatus('Sélectionne une musique puis appuie sur JOUER.');
  } catch (error) {
    setSearchStatus(error?.message || 'Recherche YouTube impossible. Vérifie la clé API et la connexion.');
  } finally {
    els.searchBtn.disabled = false;
  }
}

async function handleAudioFileImport(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  if (!file.type.startsWith('audio/')) {
    setSearchStatus('Sélectionne un fichier audio valide (MP3, WAV, M4A).');
    return;
  }

  setSearchStatus('Analyse locale du morceau…');
  els.audioAnalysisNote.textContent = 'Analyse des attaques et du tempo en cours sur cet appareil…';
  try {
    const result = await analyzeLocalAudioFile(file, settings.difficulty);
    if (localBufferPlayer) {
      localBufferPlayer.dispose();
      localBufferPlayer = null;
    }
    if (localAudioUrl) URL.revokeObjectURL(localAudioUrl);
    localAudioUrl = URL.createObjectURL(file);
    els.localAudio.src = localAudioUrl;
    els.localAudio.load();
    localAudioAnalysis = result;

    // Prépare un lecteur sample-accurate basé sur AudioContext (zéro jitter iOS <audio>)
    const ctx = sound.ensureContext();
    if (ctx && result.audioBuffer) {
      localBufferPlayer = new LocalBufferPlayer(ctx, result.audioBuffer);
      localBufferPlayer.onEnded = () => {
        if (selectedTrack?.source === 'local' && (gameMode === 'playing' || gameMode === 'paused')) {
          finishGame('Morceau terminé');
        }
      };
    }

    const cleanName = file.name.replace(/\.[^.]+$/, '');
    const track = {
      id: `local:${cleanName}:${file.size}`,
      title: cleanName,
      channel: `Audio local analysé · ${result.chart.notes.length} notes`,
      source: 'local',
      bpm: result.detectedBpm || activeBpm || 120,
      detectedBpm: result.detectedBpm,
      duration: result.duration,
    };

    currentDisplayedTracks = [track, ...BUILTIN_TRACKS];
    currentListHeading = 'Fichier importé';
    selectTrack(track);
    const bpmText = result.detectedBpm
      ? `${result.detectedBpm} BPM détecté (confiance ${Math.round(result.tempoConfidence * 100)}%)`
      : 'tempo manuel';
    els.audioAnalysisNote.textContent = `Prêt : ${result.chart.notes.length} notes calibrées sur le signal (${bpmText}).`;
    setSearchStatus('Audio analysé avec synchro haute précision. Appuie sur JOUER.');
    closeSettingsSheet();
  } catch (err) {
    els.audioAnalysisNote.textContent = `Analyse impossible : ${err?.message || 'format non pris en charge.'}`;
    setSearchStatus('Impossible d’analyser ce fichier audio.');
  }
}

/* ==================== GAME FLOW ==================== */

function clearTileNodes() {
  els.tilesLayer.replaceChildren();
  tileNodes.clear();
}

function buildChartForCurrentTrack() {
  const travel = engine.getTravelSeconds();
  if (selectedTrack.source === 'local' && localAudioAnalysis) {
    const rebuilt = buildChartFromAudioGroups(localAudioAnalysis.groups, {
      difficulty: settings.difficulty,
      duration: localAudioAnalysis.duration,
      laneProfiles: localAudioAnalysis.laneProfiles,
      fingerprint: localAudioAnalysis.fingerprint,
      startTimeSeconds: Math.max(0.6, travel * 0.8),
    });
    return rebuilt.notes;
  }

  const dur = selectedTrack.source === 'youtube'
    ? Math.max(120, yt.getDuration() || 240)
    : (selectedTrack.duration || 96);

  // Alignement sur la phase détectée/calibrée (0 si aucune calibration)
  const beatSec = 60 / Math.max(60, Math.min(220, activeBpm));
  const minLead = Math.max(travel, 1.4);
  const alignedStart = selectedTrack.source === 'youtube' && detectedBeatPhaseSec > 0
    ? detectedBeatPhaseSec + Math.ceil((minLead - detectedBeatPhaseSec) / beatSec) * beatSec
    : minLead;

  const chart = generateChart({
    trackId: selectedTrack.id,
    title: selectedTrack.title,
    bpm: activeBpm,
    difficulty: settings.difficulty,
    durationSeconds: dur,
    startTimeSeconds: alignedStart,
  });
  return chart.notes;
}

function showView(view) {
  els.shell.dataset.view = view;
  els.viewHome.hidden = view !== 'home';
  els.viewPlaying.hidden = view !== 'playing';
}

function updateHud() {
  els.hudScore.textContent = formatScore(engine.score);
  els.hudCombo.textContent = String(engine.combo);
  els.hudLives.setAttribute('aria-label', `${engine.lives} vie${engine.lives > 1 ? 's' : ''} restante${engine.lives > 1 ? 's' : ''}`);
  heartEls.forEach((el, idx) => {
    el.classList.toggle('lost', idx >= engine.lives);
  });
}

function showJudgement(label, grade) {
  els.judgement.textContent = label;
  els.judgement.dataset.grade = grade || '';
  els.judgement.classList.add('visible');
  clearTimeout(judgementTimer);
  judgementTimer = window.setTimeout(() => {
    els.judgement.classList.remove('visible');
  }, 420);
}

async function startGame() {
  if (!selectedTrack) return;
  // Déverrouillage synchrone de l'audio AVANT toute opération asynchrone
  sound.unlock();
  clearTimeout(audioUnlockCheckTimer);
  usingLocalHtmlFallback = false;

  stopLoop();
  clearTileNodes();
  activePointers.clear();
  laneBgEls.forEach((el) => el.classList.remove('pressed'));

  els.pauseOverlay.hidden = true;
  els.endOverlay.hidden = true;
  showView('playing');

  const hasVideo = selectedTrack.source === 'youtube';
  els.gameLayout.dataset.hasVideo = String(hasVideo);
  els.videoPane.hidden = !hasVideo;
  els.playingTitle.textContent = selectedTrack.title;
  els.playingMeta.textContent = `${activeBpm} BPM · ${activeBpmSource}`;

  // Mesure exacte du plateau après affichage
  const stageRect = els.stage.getBoundingClientRect();
  engine.setStageHeight(stageRect.height || window.innerHeight * 0.8);
  engine.setDifficulty(settings.difficulty);
  engine.setScrollSpeed(settings.scrollSpeed);
  engine.setReleaseTolerance(settings.releaseTolerance);
  els.hitLine.style.top = `${engine.getHitLineY()}px`;

  clock.reset();
  clock.setPhaseOffset(settings.phaseMs / 1000);
  // Compenser automatiquement la latence matérielle en mode AudioBuffer / piste intégrée
  // (LocalBufferPlayer et SoundEngine soustraient déjà outputLatency directement dans getCurrentTime()).
  clock.setHardwareLatency(0);
  sound.stopBuiltinTrack();
  localBufferPlayer?.stop();
  els.localAudio.pause();

  const notes = buildChartForCurrentTrack();
  engine.loadChart(notes, 0);
  updateHud();
  hideBanner();

  gameMode = 'playing';
  waitingForPlayback = true;

  if (selectedTrack.source === 'youtube') {
    showBanner('Chargement de la vidéo…');
    try {
      if (yt.ready && yt.player) {
        // Conserve l'activation utilisateur pour autoriser la lecture YouTube avec son
        yt.loadAndPlay(selectedTrack.videoId, 0);
      } else {
        await yt.ensureLoaded();
        yt.loadAndPlay(selectedTrack.videoId, 0);
      }
    } catch {
      finishGame('Lecteur YouTube indisponible.');
    }
    return;
  }

  if (selectedTrack.source === 'local') {
    showBanner('Démarrage audio…');
    try {
      if (localBufferPlayer) {
        try {
          await localBufferPlayer.play(0);
          usingLocalHtmlFallback = false;
        } catch {
          usingLocalHtmlFallback = true;
          els.localAudio.muted = false;
          els.localAudio.volume = 1;
          els.localAudio.currentTime = 0;
          await els.localAudio.play();
        }
      } else {
        els.localAudio.muted = false;
        els.localAudio.volume = 1;
        els.localAudio.currentTime = 0;
        await els.localAudio.play();
      }
      beginSyncedPlayback(0);
    } catch {
      finishGame('Lecture audio bloquée par le navigateur.');
    }
    return;
  }

  // Piste synthétique intégrée : synchro matérielle AudioContext (+ repli anti-gel si suspendue)
  sound.startBuiltinTrack(selectedTrack);
  beginSyncedPlayback(0);
  sound.tickBuiltinAccompaniment(0);
  scheduleAudioUnlockBannerCheck();
}

function beginSyncedPlayback(initialTime) {
  waitingForPlayback = false;
  hideBanner();
  const duration =
    selectedTrack.source === 'youtube'
      ? yt.getDuration()
      : selectedTrack.source === 'local'
        ? (localBufferPlayer && !usingLocalHtmlFallback ? localBufferPlayer.duration : Number(els.localAudio.duration) || 0)
        : selectedTrack.duration;
  clock.setDuration(duration);
  clock.start(initialTime);
  engine.start();
  startLoop();
}

function startLoop() {
  stopLoop();
  rafId = requestAnimationFrame(renderFrame);
}

function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function createTileElement(note) {
  const el = document.createElement('div');
  el.dataset.lane = String(note.lane);
  el.style.left = `${note.lane * 25}%`;

  if (note.isHold) {
    el.className = 'tile tile-hold';
    const track = document.createElement('div');
    track.className = 'hold-track';
    const fill = document.createElement('div');
    fill.className = 'hold-fill';
    track.appendChild(fill);
    const head = document.createElement('div');
    head.className = 'hold-head';
    el.append(track, head);
  } else if (note.accent || note.isChord) {
    el.className = 'tile tile-special';
  } else {
    el.className = 'tile tile-tap';
  }

  els.tilesLayer.appendChild(el);
  tileNodes.set(note.id, el);
  return el;
}

function renderFrame() {
  if (gameMode !== 'playing' || waitingForPlayback) return;

  const { events, removed, musicalTime } = engine.step();

  if (selectedTrack?.source === 'builtin') {
    sound.tickBuiltinAccompaniment(clock.getRawTime());
    if (clock.getRawTime() >= selectedTrack.duration) {
      finishGame('Morceau terminé');
      return;
    }
  }

  for (const r of removed) {
    const node = tileNodes.get(r.id);
    if (node) {
      node.remove();
      tileNodes.delete(r.id);
    }
  }

  for (const ev of events) {
    if (ev.type === 'seek') {
      clearTileNodes();
      showBanner('Synchronisation recalée');
      setTimeout(hideBanner, 1200);
    } else if (ev.type === 'hold-complete') {
      showJudgement(ev.grade || 'HOLD PARFAIT', 'PERFECT');
      sound.playHitTone(ev.lane, 'PERFECT', selectedTrack);
      updateHud();
    } else if (ev.type === 'miss') {
      showJudgement(ev.reason || 'RATÉ', 'MISS');
      sound.playMissTone();
      updateHud();
    }
  }

  if (engine.state === 'ended') {
    finishGame(engine.endReason || 'Partie terminée');
    return;
  }

  // Synchronise les éléments DOM actifs (uniquement GPU transform: translate3d)
  const activeIds = new Set();
  for (const note of engine.activeNotes) {
    activeIds.add(note.id);
    let el = tileNodes.get(note.id);
    const geo = engine.computeNoteGeometry(note, musicalTime);

    if (!geo.visible) {
      if (el) el.style.visibility = 'hidden';
      continue;
    }
    if (!el) el = createTileElement(note);
    el.style.visibility = 'visible';
    el.style.height = `${Math.round(geo.height)}px`;
    el.style.transform = `translate3d(0, ${geo.topY.toFixed(1)}px, 0)`;

    if (note.isHold) {
      el.classList.toggle('is-holding', note.holdState === HOLD_STATES.ACTIVE);
      el.classList.toggle('is-suspended', note.holdState === HOLD_STATES.SUSPENDED);
      el.style.setProperty('--hold-progress', note.holdProgress.toFixed(3));
    }
  }

  for (const [id, node] of tileNodes) {
    if (!activeIds.has(id)) {
      node.remove();
      tileNodes.delete(id);
    }
  }

  rafId = requestAnimationFrame(renderFrame);
}

function pauseGame() {
  if (gameMode !== 'playing') return;
  if (waitingForPlayback) {
    quitToHome();
    return;
  }

  gameMode = 'paused';
  clearTimeout(audioUnlockCheckTimer);
  stopLoop();
  clock.pause();
  engine.pause();

  if (selectedTrack.source === 'youtube') yt.pause();
  else if (selectedTrack.source === 'local') {
    if (localBufferPlayer && !usingLocalHtmlFallback) localBufferPlayer.pause();
    else els.localAudio.pause();
  } else sound.pauseBuiltinTrack();

  activePointers.clear();
  laneBgEls.forEach((el) => el.classList.remove('pressed'));
  showPauseOverlay();
}

function updateAutoFixButton(btn) {
  const rec = engine.getRecommendedOffsetMs();
  if (!rec) {
    btn.hidden = true;
    delete btn.dataset.delta;
    return;
  }
  const direction = rec.deltaMs > 0 ? 'retard' : 'avance';
  btn.textContent = `Décalage moyen : ${Math.abs(rec.deltaMs)} ms en ${direction} · Corriger`;
  btn.dataset.delta = String(rec.deltaMs);
  btn.hidden = false;
}

function showPauseOverlay() {
  els.pauseSub.textContent = `Score · ${formatScore(engine.score)} · Précision · ${engine.getAccuracy()}%`;
  els.pausePhaseVal.textContent = formatPhaseMs(settings.phaseMs);
  updateAutoFixButton(els.pauseAutoFixBtn);
  els.pauseOverlay.hidden = false;
}

async function resumeGame() {
  if (gameMode !== 'paused') return;
  sound.unlock();
  els.pauseOverlay.hidden = true;

  if (selectedTrack.source === 'youtube') {
    showBanner('Reprise…');
    yt.play();
    return; // onPlaying reprendra la boucle quand YouTube confirme
  }

  if (selectedTrack.source === 'local') {
    try {
      if (localBufferPlayer && !usingLocalHtmlFallback) {
        await localBufferPlayer.play();
        clock.resume(localBufferPlayer.getCurrentTime());
      } else {
        await els.localAudio.play();
        clock.resume(Number(els.localAudio.currentTime) || 0);
      }
    } catch {
      showPauseOverlay();
      return;
    }
  } else {
    sound.resumeBuiltinTrack();
    clock.resume(sound.getBuiltinTime());
    scheduleAudioUnlockBannerCheck();
  }

  engine.resume();
  gameMode = 'playing';
  startLoop();
}

function finishGame(reason) {
  if (gameMode === 'ended') return;
  gameMode = 'ended';
  clearTimeout(audioUnlockCheckTimer);
  waitingForPlayback = false;
  stopLoop();
  hideBanner();
  clock.end();
  engine.end(reason);

  if (selectedTrack?.source === 'youtube') yt.pause();
  else if (selectedTrack?.source === 'local') {
    if (localBufferPlayer && !usingLocalHtmlFallback) localBufferPlayer.pause();
    else els.localAudio.pause();
  } else sound.stopBuiltinTrack();

  els.pauseOverlay.hidden = true;
  const summary = engine.getSummary();
  const saved = saveScore(selectedTrack?.id, summary.score);

  els.endTitle.textContent = reason === 'Morceau terminé' ? 'Bien joué' : 'Partie terminée';
  els.endReason.textContent = `${selectedTrack?.title || ''} · ${reason}`;
  els.endScore.textContent = formatScore(summary.score);
  els.endRecordNote.hidden = !(saved.isNewTrackBest || saved.isNewGlobalBest);
  els.endAccuracy.textContent = `${summary.accuracy}%`;
  els.endMaxCombo.textContent = String(summary.maxCombo);
  els.endBest.textContent = formatScore(saved.trackBest || saved.globalBest);
  updateAutoFixButton(els.endAutoFixBtn);
  els.endOverlay.hidden = false;
  els.homeGlobalBest.textContent = formatScore(saved.globalBest);
  updateSelectedUI();
}

function quitToHome() {
  clearTimeout(audioUnlockCheckTimer);
  stopLoop();
  clearTileNodes();
  hideBanner();
  waitingForPlayback = false;
  gameMode = 'idle';
  clock.reset();
  if (selectedTrack?.source === 'youtube') yt.pause();
  localBufferPlayer?.stop();
  els.localAudio.pause();
  sound.stopBuiltinTrack();
  els.pauseOverlay.hidden = true;
  els.endOverlay.hidden = true;
  showView('home');
  renderTrackList(currentDisplayedTracks, currentListHeading);
  updateSelectedUI();
}

/* ==================== INPUT HANDLING (iPhone Multi-touch + Clavier) ==================== */

function handleLanePress(lane, pointerY = null, source = {}) {
  sound.unlock();
  laneBgEls[lane]?.classList.add('pressed');
  if (gameMode !== 'playing' || waitingForPlayback) return;

  const res = engine.pressLane(lane, pointerY, source);
  if (res.type === 'hit') {
    const node = tileNodes.get(res.note.id);
    if (node) {
      node.remove();
      tileNodes.delete(res.note.id);
    }
    const label = res.grade === 'PERFECT' ? 'PARFAIT' : res.grade === 'SUPER' ? 'SUPER' : 'BIEN';
    showJudgement(label, res.grade);
    if (selectedTrack.source !== 'local') sound.playHitTone(lane, res.grade, selectedTrack);
    updateHud();
  } else if (res.type === 'hold-start' || res.type === 'hold-resume') {
    showJudgement('MAINTIENS', 'SUPER');
    if (selectedTrack.source !== 'local') sound.playHitTone(lane, 'SUPER', selectedTrack);
  }
}

function handleLaneRelease(lane) {
  laneBgEls[lane]?.classList.remove('pressed');
  if (gameMode !== 'playing' || waitingForPlayback) return;

  const res = engine.releaseLane(lane);
  if (res.type === 'hold-complete') {
    const node = tileNodes.get(res.note.id);
    if (node) {
      node.remove();
      tileNodes.delete(res.note.id);
    }
    showJudgement(res.grade || 'HOLD PARFAIT', 'PERFECT');
    if (selectedTrack.source !== 'local') sound.playHitTone(lane, 'PERFECT', selectedTrack);
    updateHud();
  } else if (res.type === 'miss') {
    const node = tileNodes.get(res.note.id);
    if (node) {
      node.remove();
      tileNodes.delete(res.note.id);
    }
    showJudgement(res.reason || 'RATÉ', 'MISS');
    sound.playMissTone();
    updateHud();
    if (res.gameOver) finishGame('Plus de vies');
  }
}

els.touchGrid.querySelectorAll('.touch-lane').forEach((btn) => {
  const lane = Number(btn.dataset.lane);
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, lane);
    try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const rect = els.stage.getBoundingClientRect();
    handleLanePress(lane, e.clientY - rect.top, { pointerId: e.pointerId });
  });

  const endPointer = (e) => {
    if (!activePointers.has(e.pointerId)) return;
    const heldLane = activePointers.get(e.pointerId);
    activePointers.delete(e.pointerId);
    if (document.hidden || gameMode === 'paused') return;
    handleLaneRelease(heldLane);
  };

  btn.addEventListener('pointerup', endPointer);
  btn.addEventListener('pointercancel', endPointer);
  btn.addEventListener('lostpointercapture', endPointer);
});

const KEY_MAP = { d: 0, f: 1, j: 2, k: 3 };
document.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) return;
  const k = e.key.toLowerCase();
  if (k === ' ' && (gameMode === 'playing' || gameMode === 'paused')) {
    e.preventDefault();
    if (gameMode === 'playing') pauseGame();
    else resumeGame();
    return;
  }
  const lane = KEY_MAP[k];
  if (lane !== undefined && gameMode === 'playing') {
    e.preventDefault();
    handleLanePress(lane, null, { inputKey: k });
  }
});

document.addEventListener('keyup', (e) => {
  const lane = KEY_MAP[e.key.toLowerCase()];
  if (lane !== undefined) handleLaneRelease(lane);
});

/* ==================== SETTINGS SHEET ==================== */

function openSettingsSheet() {
  syncSettingsUI();
  els.settingsSheet.hidden = false;
}

function stopLatencyCalibrator() {
  sound.stopMetronome();
  els.latencyToggleBtn.textContent = 'Métronome';
  els.latencyTapBtn.disabled = true;
  els.metroDot.classList.remove('beat');
  latencySamples = [];
  els.latencyTapLabel.textContent = 'Taper sur le clic';
}

function closeSettingsSheet() {
  stopLatencyCalibrator();
  els.settingsSheet.hidden = true;
}

els.openSettingsHome.addEventListener('click', openSettingsSheet);
els.pauseSettingsBtn.addEventListener('click', openSettingsSheet);
els.closeSettings.addEventListener('click', closeSettingsSheet);
els.settingsSheet.addEventListener('click', (e) => {
  if (e.target === els.settingsSheet) closeSettingsSheet();
});

els.nudgeMinusBtn.addEventListener('click', () => {
  applyPhaseMs(settings.phaseMs - 25);
});
els.nudgePlusBtn.addEventListener('click', () => {
  applyPhaseMs(settings.phaseMs + 25);
});

const applySuggestedCorrection = (btn) => {
  const delta = Number(btn.dataset.delta);
  if (!Number.isFinite(delta) || !delta) return;
  // Si les appuis sont en retard (+delta), on augmente phaseMs pour que les tuiles arrivent plus tard avec le son.
  applyPhaseMs(settings.phaseMs + delta);
  engine.clearHitOffsets();
  btn.hidden = true;
  showBanner(`Phase ajustée (${formatPhaseMs(settings.phaseMs)})`);
  setTimeout(hideBanner, 1200);
};
els.pauseAutoFixBtn.addEventListener('click', () => applySuggestedCorrection(els.pauseAutoFixBtn));
els.endAutoFixBtn.addEventListener('click', () => applySuggestedCorrection(els.endAutoFixBtn));

els.difficultyControl.querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.difficulty = btn.dataset.value;
    saveSettings({ difficulty: settings.difficulty });
    engine.setDifficulty(settings.difficulty);
    setSegmentedActive(els.difficultyControl, settings.difficulty);
  });
});

els.speedControl.querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.scrollSpeed = btn.dataset.value;
    saveSettings({ scrollSpeed: settings.scrollSpeed });
    engine.setScrollSpeed(settings.scrollSpeed);
    setSegmentedActive(els.speedControl, settings.scrollSpeed);
  });
});

els.tileSkinControl.querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.tileSkin = btn.dataset.value;
    saveSettings({ tileSkin: settings.tileSkin });
    els.tilesLayer.dataset.tileSkin = settings.tileSkin;
    setSegmentedActive(els.tileSkinControl, settings.tileSkin);
  });
});

els.holdTolControl.querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.releaseTolerance = btn.dataset.value;
    saveSettings({ releaseTolerance: settings.releaseTolerance });
    engine.setReleaseTolerance(settings.releaseTolerance);
    setSegmentedActive(els.holdTolControl, settings.releaseTolerance);
  });
});

els.bpmInput.addEventListener('change', () => {
  const val = Math.max(60, Math.min(220, Math.round(Number(els.bpmInput.value) || 120)));
  activeBpm = val;
  activeBpmSource = 'calibré manuellement';
  els.bpmInput.value = String(val);
  els.bpmSourceText.textContent = activeBpmSource;
  if (selectedTrack) {
    saveTrackCalibration(selectedTrack.id, { bpm: val, phaseMs: settings.phaseMs, source: activeBpmSource });
  }
});

els.tapTempoBtn.addEventListener('click', () => {
  const now = performance.now();
  const mediaNow = readActiveMediaTime();
  if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2200) {
    tapTimes = [];
    tapMediaTimes = [];
  }
  tapTimes.push(now);
  tapMediaTimes.push(mediaNow);
  els.tapStatus.textContent = `Tap ${tapTimes.length}/4…`;
  if (tapTimes.length === 4) {
    // Privilégie le temps média réel quand le morceau tourne pour caler BPM + phase exacte
    const useMedia = tapMediaTimes[3] - tapMediaTimes[0] > 0.7;
    const cal = calculateCalibratedBpmAndPhase(useMedia ? tapMediaTimes : tapTimes.map((t) => t / 1000));
    if (cal) {
      activeBpm = cal.bpm;
      activeBpmSource = useMedia ? 'calibré BPM + phase' : 'calibré (4 taps)';
      if (useMedia) detectedBeatPhaseSec = cal.phaseSeconds;
      els.bpmInput.value = String(cal.bpm);
      els.bpmSourceText.textContent = activeBpmSource;
      els.tapStatus.textContent = useMedia
        ? `Calibré : ${cal.bpm} BPM + phase du temps fort (précision ±${cal.consistencyMs} ms).`
        : `BPM calibré : ${cal.bpm} (±${cal.consistencyMs} ms). Relance pour appliquer.`;
      if (selectedTrack) {
        saveTrackCalibration(selectedTrack.id, { bpm: cal.bpm, phaseMs: settings.phaseMs, source: activeBpmSource });
      }
    } else {
      els.tapStatus.textContent = 'Taps irréguliers. Recommence en rythme.';
    }
    tapTimes = [];
    tapMediaTimes = [];
  }
});

// Recalage manuel du tempo YouTube pendant la partie (8 temps tapés).
const beatSyncBtn = $('beatSyncBtn');
let beatTaps = [];
let beatRaf = 0;
function stopBeatSync() {
  if (beatRaf) cancelAnimationFrame(beatRaf);
  beatRaf = 0;
  beatTaps = [];
  if (beatSyncBtn) beatSyncBtn.textContent = 'Caler les tuiles sur le rythme';
}
if (beatSyncBtn) {
  beatSyncBtn.addEventListener('click', () => {
    if (selectedTrack?.source !== 'youtube' || waitingForPlayback) return;
    if (gameMode === 'playing') {
      gameMode = 'calibrating';
      stopLoop();
      clearTileNodes();
      const follow = () => {
        if (gameMode !== 'calibrating') return;
        clock.tick();
        beatRaf = requestAnimationFrame(follow);
      };
      follow();
      beatSyncBtn.textContent = 'Appuie ici sur chaque temps (8 fois)';
      return;
    }
    if (gameMode !== 'calibrating') return;
    const t = clock.getRawTime();
    if (beatTaps.length && t - beatTaps[beatTaps.length - 1] > 2) beatTaps = [];
    beatTaps.push(t);
    beatSyncBtn.textContent = `Appuie en rythme : ${beatTaps.length}/8`;
    if (beatTaps.length < 8) return;
    const grid = fitBeatGrid(beatTaps);
    if (!grid) {
      beatTaps = [];
      beatSyncBtn.textContent = 'Rythme irrégulier, recommence (8 fois)';
      return;
    }
    activeBpm = grid.bpm;
    activeBpmSource = 'calé sur la vidéo';
    const beat = 60 / grid.bpm;
    detectedBeatPhaseSec = (((grid.start - settings.phaseMs / 1000) % beat) + beat) % beat;
    els.bpmInput.value = String(grid.bpm);
    saveTrackCalibration(selectedTrack.id, {
      bpm: grid.bpm, phaseMs: settings.phaseMs,
      source: activeBpmSource, beatPhaseSec: detectedBeatPhaseSec,
    });
    stopBeatSync();
    startGame();
  });
}

els.phaseSlider.addEventListener('input', () => {
  applyPhaseMs(Number(els.phaseSlider.value) || 0);
});

els.latencyToggleBtn.addEventListener('click', () => {
  sound.unlock();
  if (sound.metronomeActive) {
    stopLatencyCalibrator();
    els.latencyStatus.textContent = 'Métronome arrêté.';
    return;
  }
  latencySamples = [];
  els.latencyToggleBtn.textContent = 'Arrêter';
  els.latencyTapBtn.disabled = false;
  els.latencyTapLabel.textContent = 'Taper (0/4)';
  els.latencyStatus.textContent = 'Tape 4 fois exactement au moment où tu entends le clic.';
  sound.startMetronome(120, () => {
    els.metroDot.classList.add('beat');
    setTimeout(() => els.metroDot.classList.remove('beat'), 110);
  });
});

els.latencyTapBtn.addEventListener('click', () => {
  const errMs = sound.measureMetronomeTapOffsetMs(performance.now());
  if (errMs === null) return;
  latencySamples.push(errMs);
  els.latencyTapLabel.textContent = `Taper (${latencySamples.length}/4)`;
  if (latencySamples.length >= 4) {
    const sorted = [...latencySamples].sort((a, b) => a - b);
    const median = Math.round((sorted[1] + sorted[2]) / 2);
    // Si l'utilisateur entend et tape +90 ms après l'émission du clic, la phase positive retarde les tuiles de +90 ms.
    const calibratedMs = Math.max(-350, Math.min(350, median));
    applyPhaseMs(calibratedMs);
    stopLatencyCalibrator();
    els.latencyStatus.textContent = `Latence mesurée : ${formatPhaseMs(median)} → phase appliquée à ${formatPhaseMs(calibratedMs)}.`;
  }
});

els.testSoundBtn.addEventListener('click', () => {
  const state = sound.playTestTone();
  if (state === 'running') {
    els.sfxStatusNote.textContent = 'Son actif. Tu devrais entendre un arpège de test.';
  } else if (state === 'unavailable') {
    els.sfxStatusNote.textContent = 'Audio Web indisponible sur ce navigateur.';
  } else {
    els.sfxStatusNote.textContent = 'Audio en attente de déblocage navigateur. Vérifie aussi le mode silencieux.';
  }
});

els.sfxToggle.addEventListener('click', () => {
  sound.unlock();
  settings.soundFx = !settings.soundFx;
  sound.setEnabled(settings.soundFx);
  saveSettings({ soundFx: settings.soundFx });
  els.sfxToggle.setAttribute('aria-pressed', String(settings.soundFx));
  els.sfxToggle.textContent = settings.soundFx ? 'Activés' : 'Coupés';
});

els.stageBannerBtn.addEventListener('click', () => {
  const state = sound.unlock();
  if (state === 'running') {
    hideBanner();
    sound.tickBuiltinAccompaniment(sound.getBuiltinTime());
  } else {
    showBanner('Vérifie le son du navigateur / mode silencieux', { actionLabel: 'Réessayer', kind: 'audio' });
  }
});

/* ==================== GLOBAL LISTENERS ==================== */

els.searchForm.addEventListener('submit', handleSearchSubmit);
els.quickAudioInput.addEventListener('change', handleAudioFileImport);
els.settingsAudioInput.addEventListener('change', handleAudioFileImport);
els.playBtn.addEventListener('click', startGame);
els.pauseBtn.addEventListener('click', pauseGame);
els.resumeBtn.addEventListener('click', resumeGame);
els.pauseRestartBtn.addEventListener('click', startGame);
els.pauseQuitBtn.addEventListener('click', quitToHome);
els.replayBtn.addEventListener('click', startGame);
els.changeSongBtn.addEventListener('click', quitToHome);

els.localAudio.addEventListener('ended', () => {
  if (selectedTrack?.source === 'local' && (gameMode === 'playing' || gameMode === 'paused')) {
    finishGame('Morceau terminé');
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && gameMode === 'playing' && !waitingForPlayback) {
    pauseGame();
  }
});

window.addEventListener('resize', () => {
  if (gameMode === 'playing' || gameMode === 'paused') {
    const rect = els.stage.getBoundingClientRect();
    if (rect.height > 0) {
      engine.setStageHeight(rect.height);
      els.hitLine.style.top = `${engine.getHitLineY()}px`;
    }
  }
});

/* ==================== INIT ==================== */

els.youtubeApiKey.value = localStorage.getItem(YOUTUBE_API_KEY_STORAGE) || '';
els.saveYoutubeApiKey.addEventListener('click', () => {
  const key = els.youtubeApiKey.value.trim();
  if (!key) {
    setSearchStatus('Colle ta clé API avant de l’enregistrer.');
    return;
  }
  try {
    localStorage.setItem(YOUTUBE_API_KEY_STORAGE, key);
    setSearchStatus('Clé YouTube enregistrée sur cet appareil. Tu peux rechercher.');
  } catch {
    setSearchStatus('Stockage indisponible dans Safari. Autorise le stockage du site.');
  }
});
els.clearYoutubeApiKey.addEventListener('click', () => {
  localStorage.removeItem(YOUTUBE_API_KEY_STORAGE);
  els.youtubeApiKey.value = '';
  setSearchStatus('Clé YouTube effacée de cet appareil.');
});
els.homeGlobalBest.textContent = formatScore(getGlobalBest());
selectTrack(BUILTIN_TRACKS[0]);
renderTrackList(BUILTIN_TRACKS, 'Essai immédiat');

// Indique discrètement si la recherche YouTube serveur est active
fetch('/api/youtube/status')
  .then((r) => r.json())
  .then((data) => {
    if (!data.configured) {
      setSearchStatus('Colle un lien YouTube, importe un audio ou choisis une piste ci-dessous.');
    }
  })
  .catch(() => {});

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
