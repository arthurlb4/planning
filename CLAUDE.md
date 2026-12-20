# Planning — instructions Claude Code

## Git
- Toujours committer et pousser directement sur `main`.
- Ne jamais créer de branche feature, sauf demande explicite.

## Lecteur (appli Windows)
- On travaille uniquement sur l'appli native (`lecteur/natif`, compilée par `.github/workflows/natif.yml`).
- L'appli Electron (`lecteur/desktop/main.js`, `preload.js`, workflow `desktop.yml`) est abandonnée : ne plus la modifier.
- Les autres fichiers de `lecteur/desktop` (remux.js, torrent.js, torrent-proc.js, qstream.js, ranger.js, backend.js) restent
  utilisés : c'est le serveur local de l'appli native.
