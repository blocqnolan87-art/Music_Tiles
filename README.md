# Music Tiles

Jeu de rythme web installable : choisis une vidéo YouTube intégrable, règle le BPM et joue avec les quatre colonnes. Les fichiers publiés sont directement à la racine du dépôt pour que GitHub Pages puisse servir `index.html`.

## Tester en local

Depuis la racine du projet, lance un serveur HTTP, par exemple :

```sh
python3 -m http.server 8000
```

Ouvre ensuite <http://localhost:8000>. La recherche YouTube nécessite une clé API.

## Publier avec GitHub Pages

Dans `Settings > Pages`, choisis `Deploy from a branch`, la branche `main` et le dossier `/ (root)`, puis enregistre. Après le déploiement, ouvre l'URL affichée dans ces réglages.

## Configurer la recherche YouTube

1. Active YouTube Data API v3 dans Google Cloud et crée une clé API.
2. Dans le jeu, ouvre `Réglages et clé YouTube API`, saisis la clé et enregistre-la.
3. Restreins la clé à YouTube Data API v3 et au référent HTTP de ton site (par exemple `https://blocqnolan87-art.github.io/*`).

La clé reste dans le stockage local du navigateur ; ne l'ajoute jamais au dépôt. La recherche utilise `search.list` et consomme le quota Google. La lecture passe par le lecteur YouTube officiel : certaines vidéos ne permettent pas l'intégration. Le lecteur ne donnant pas accès au signal audio, le BPM se règle manuellement.

## Fichiers

- `index.html` : interface, recherche YouTube et logique du jeu.
- `manifest.webmanifest` et `sw.js` : installation et cache hors ligne de l'application.
