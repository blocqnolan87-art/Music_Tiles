import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const JS_DIR = path.resolve(__dirname, 'js');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string') return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

/**
 * Proxy serveur sécurisé pour la recherche YouTube Data API v3.
 * La clé reste exclusivement dans process.env.YOUTUBE_API_KEY (jamais exposée au frontend).
 */
app.get('/api/youtube/status', (_req, res) => {
  res.json({ configured: Boolean(process.env.YOUTUBE_API_KEY?.trim()) });
});

app.get('/api/youtube/search', async (req, res) => {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  if (!apiKey) {
    return res.status(503).json({
      error: 'YOUTUBE_KEY_MISSING',
      message: 'La recherche YouTube serveur n’est pas configurée (variable YOUTUBE_API_KEY manquante). Colle directement un lien YouTube, importe un fichier audio ou lance une piste intégrée.',
    });
  }

  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query || query.length > 120) {
    return res.status(400).json({
      error: 'INVALID_QUERY',
      message: 'Saisis un titre ou un artiste (1 à 120 caractères).',
    });
  }

  const url = new URL('https://youtube.googleapis.com/youtube/v3/search');
  url.search = new URLSearchParams({
    part: 'snippet',
    q: query,
    type: 'video',
    maxResults: '12',
    videoEmbeddable: 'true',
    videoSyndicated: 'true',
    safeSearch: 'moderate',
    relevanceLanguage: 'fr',
    key: apiKey,
  }).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const upstream = await fetch(url.toString(), { signal: controller.signal });
    const data = await upstream.json();
    if (!upstream.ok) {
      const reason = data?.error?.errors?.[0]?.reason;
      const status = reason === 'quotaExceeded' ? 429 : 502;
      return res.status(status).json({
        error: reason || 'UPSTREAM_ERROR',
        message: reason === 'quotaExceeded'
          ? 'Quota de recherche YouTube atteint pour aujourd’hui.'
          : 'La recherche YouTube est temporairement indisponible.',
      });
    }

    const items = (Array.isArray(data?.items) ? data.items : [])
      .filter((item) => item?.id?.videoId && YOUTUBE_ID_RE.test(item.id.videoId) && item.snippet)
      .map((item) => ({
        id: item.id.videoId,
        title: String(item.snippet.title || '').slice(0, 180),
        channel: String(item.snippet.channelTitle || 'YouTube').slice(0, 100),
        thumbnail: safeHttpsUrl(
          item.snippet.thumbnails?.high?.url ||
          item.snippet.thumbnails?.medium?.url ||
          item.snippet.thumbnails?.default?.url || ''
        ),
      }));

    return res.json({ items });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return res.status(504).json({
      error: isAbort ? 'TIMEOUT' : 'FETCH_ERROR',
      message: isAbort
        ? 'La recherche YouTube a expiré. Vérifie ta connexion.'
        : 'Impossible de joindre YouTube pour le moment.',
    });
  } finally {
    clearTimeout(timeout);
  }
});

app.get('/api/youtube/video', async (req, res) => {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!YOUTUBE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'INVALID_ID', message: 'Identifiant vidéo invalide.' });
  }
  if (!apiKey) {
    return res.status(503).json({ error: 'YOUTUBE_KEY_MISSING', message: 'Clé serveur non configurée.' });
  }

  const url = new URL('https://youtube.googleapis.com/youtube/v3/videos');
  url.search = new URLSearchParams({
    part: 'snippet',
    id,
    key: apiKey,
  }).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const upstream = await fetch(url.toString(), { signal: controller.signal });
    const data = await upstream.json();
    const snippet = data?.items?.[0]?.snippet;
    if (!upstream.ok || !snippet) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Vidéo introuvable.' });
    }
    return res.json({
      id,
      title: String(snippet.title || '').slice(0, 180),
      channel: String(snippet.channelTitle || 'YouTube').slice(0, 100),
      thumbnail: safeHttpsUrl(
        snippet.thumbnails?.high?.url ||
        snippet.thumbnails?.medium?.url ||
        snippet.thumbnails?.default?.url || ''
      ),
      tags: Array.isArray(snippet.tags) ? snippet.tags.slice(0, 20).map((t) => String(t).slice(0, 40)) : [],
      description: String(snippet.description || '').slice(0, 900),
    });
  } catch {
    return res.status(502).json({ error: 'FETCH_ERROR', message: 'Métadonnées indisponibles.' });
  } finally {
    clearTimeout(timeout);
  }
});

// Fichiers publics explicitement autorisés (aucune exposition de server.js, package.json, tests, etc.)
const publicFiles = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-cache' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }],
  ['/icon.svg', { file: 'icon.svg', type: 'image/svg+xml', cache: 'public, max-age=3600' }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', type: 'application/manifest+json', cache: 'no-cache' }],
  ['/sw.js', { file: 'sw.js', type: 'application/javascript; charset=utf-8', cache: 'no-cache' }],
]);

for (const [route, meta] of publicFiles) {
  app.get(route, (_req, res) => {
    res.type(meta.type);
    res.set('Cache-Control', meta.cache);
    res.sendFile(path.join(__dirname, meta.file));
  });
}

// Modules ES publics dans /js/ avec confinement strict de chemin
app.get('/js/:file', (req, res) => {
  const name = req.params.file;
  if (!/^[a-z0-9-]+\.js$/.test(name)) {
    return res.status(404).send('Not found');
  }
  const resolved = path.resolve(JS_DIR, name);
  if (!resolved.startsWith(JS_DIR + path.sep)) {
    return res.status(403).send('Forbidden');
  }
  res.type('application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(resolved, (err) => {
    if (err && !res.headersSent) res.status(404).send('Not found');
  });
});

app.use((req, res) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/') && !path.extname(req.path) && req.accepts('html')) {
    res.set('Cache-Control', 'no-cache');
    return res.sendFile(path.join(__dirname, 'index.html'));
  }
  res.status(404).json({ error: 'Not found' });
});

app.listen(PORT, HOST, () => {
  console.log(`Music Tiles running at http://${HOST}:${PORT}`);
});
