// Lecture des films MKV (et autres formats que Chromium ne lit pas) dans l'appli Windows : petit serveur local (127.0.0.1)
// qui fait passer le film par ffmpeg. L'image est gardée telle quelle (ou convertie si la carte graphique ne la décode pas),
// le son (souvent Dolby) est converti en AAC stéréo, le tout envoyé en MP4 fragmenté que l'appli lit directement.
//   /probe?url=…                       durée, pistes audio, codec vidéo
//   /remux?url=…&ss=…&a=…&v=copy|enc   film à partir de ss secondes, piste audio a
//   /live?url=…                        chaîne en direct, son converti en AAC (Dolby non lu par Chromium)
//   /adcut?f=…                        replay : pages de pub trouvées dans le fichier écrit par mpv
//   …&via=vlc                          le flux arrive par VLC (serveurs qui refusent ffmpeg)
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
// processus lancés en priorité basse (ffmpeg, VLC) : une conversion lourde ne fige plus le PC
function spawn(cmd, args, opts) {
  const p = cp.spawn(cmd, args, opts);
  try { if (p.pid) os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) {}
  return p;
}
const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/i;   // sous-titres texte (les sous-titres en images ne se convertissent pas)
const SUBS = new Map();                                        // jeton → fichier WebVTT en cours d'écriture

// 403 : souvent la connexion précédente (chaîne ou film d'avant) que le serveur n'a pas encore libérée, alors qu'il
// n'autorise qu'une lecture à la fois par compte → on réessaie deux fois, 3 s plus tard.
async function probe(ffmpeg, src, vlcPath) {
  if (vlcPath) {                                     // par VLC : un second essai 3 s plus tard (connexion précédente pas encore libérée)
    const a = await probeOnce(ffmpeg, src, vlcPath); if (a.ok) return a;
    await new Promise(r => setTimeout(r, 3000));
    return probeOnce(ffmpeg, src, vlcPath);
  }
  let j;
  for (let k = 0; k < 3; k++) {
    if (k) await new Promise(r => setTimeout(r, 3000));
    j = await probeOnce(ffmpeg, src);
    if (j.ok || !/\b403\b|forbidden/i.test(j.err || '')) return j;
  }
  j.denied = true;
  return j;
}
function probeOnce(ffmpeg, src, vlcPath) {
  return new Promise(resolve => {
    const log = vlcPath ? path.join(os.tmpdir(), 'lecteur-iptv-vlc-' + Date.now().toString(36) + '.log') : '';
    const vlc = vlcPath ? vlcSource(vlcPath, src, 0, log) : null;
    const ff = spawn(ffmpeg, vlc ? ['-hide_banner', '-f', 'mpegts', '-i', 'pipe:0'] : ['-hide_banner', '-rw_timeout', '20000000', '-i', src], { windowsHide: true });
    if (vlc) viaVlc(ff, vlc);
    let txt = '';
    const done = () => {
      const d = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const duration = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0;
      const lines = txt.split(/\r?\n/), audio = [], subs = [];
      let si = 0;
      let vcodec = '', vprofile = '', vh = 0, vhdr = false;
      lines.forEach((l, i) => {
        const v = l.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\(([a-z]{2,3}|\?\?\?)\))?: Video: (\w+)(?: \(([^)]*)\))?/);
        if (v && !vcodec) { vcodec = v[2]; vprofile = v[3] || ''; const r = l.match(/,\s*(\d{3,5})x(\d{3,5})/); if (r) vh = +r[2]; vhdr = /smpte2084|arib-std-b67/i.test(l); }   // hauteur de l'image ; HDR (PQ / HLG)
        const a = l.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\(([a-z]{2,3}|\?\?\?)\))?: Audio: (\w+)[^,]*,\s*\d+ Hz,\s*([^,]+)/);
        if (a) {
          let title = '';
          for (let k = i + 1; k < Math.min(i + 6, lines.length) && !/Stream #/.test(lines[k]); k++) { const t = lines[k].match(/^\s+title\s*:\s*(.+)$/); if (t) title = t[1].trim(); }
          audio.push({ i: audio.length, lang: a[1] && a[1] !== '???' ? a[1] : '', codec: a[2], ch: a[3].trim(), title, def: /\(default\)/.test(l) });
        }
        const sb = l.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\(([a-z]{2,3}|\?\?\?)\))?: Subtitle: (\w+)/);
        if (sb) {
          let title = '';
          for (let k = i + 1; k < Math.min(i + 6, lines.length) && !/Stream #/.test(lines[k]); k++) { const t = lines[k].match(/^\s+title\s*:\s*(.+)$/); if (t) title = t[1].trim(); }
          if (TEXT_SUBS.test(sb[2])) subs.push({ i: si, lang: sb[1] && sb[1] !== '???' ? sb[1] : '', codec: sb[2], title, forced: /forced/i.test(l + title) });
          si++;
        }
      });
      // chapitres (générique de fin, intro…) : « Chapter #0:3: start 2520.0, end 2610.0 » puis « title : Credits »
      const chapters = [];
      lines.forEach((l, i) => {
        const c = l.match(/Chapter #\d+:\d+: start (-?[\d.]+), end (-?[\d.]+)/); if (!c) return;
        let title = '';
        for (let k = i + 1; k < Math.min(i + 4, lines.length) && !/Chapter #|Stream #/.test(lines[k]); k++) { const t = lines[k].match(/^\s+title\s*:\s*(.+)$/); if (t) title = t[1].trim(); }
        chapters.push({ start: +c[1], end: +c[2], title });
      });
      // En cas d'échec : la cause donnée par ffmpeg (erreur HTTP du serveur, délai, format…)
      const err = lines.filter(l => /error|failed|denied|forbidden|refused|timed out|invalid|not found|\b[45]\d\d\b/i.test(l) && !/^\s*(Stream|Duration|Input|Metadata)/.test(l)).slice(-3).join(' · ').slice(0, 300);
      let verr = '';
      if (vlc && !vcodec) {                          // cause donnée par VLC (journal) : erreurs de connexion, format non pris en charge…
        try { verr = fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(l => /error|warning.*(http|access|mux)/i.test(l)).map(l => l.replace(/^.*?(error|warning)\s*:\s*/i, '')).filter((l, i, a) => a.indexOf(l) === i).slice(-4).join(' · ').slice(0, 300); } catch (e) {}
      }
      if (log) setTimeout(() => fs.unlink(log, () => {}), 2000);
      if (/DOVI configuration|dolby vision/i.test(txt)) vhdr = true;
      resolve({ duration, vcodec, vprofile, vh, hdr: vhdr, audio, subs, chapters, ok: !!(duration || vcodec), err: vlc && !vcodec ? 'VLC n\'a rien pu lire' + (verr ? ' : ' + verr : '') : err, vlc: !!vlc });
    };
    ff.stderr.on('data', b => { txt += b; });
    ff.on('exit', done); ff.on('error', e => resolve({ ok: false, audio: [], err: 'ffmpeg ne démarre pas : ' + (e && e.message || e) }));
    setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, vlcPath ? 40000 : 25000);
  });
}

/* Aperçu d'une image du film (survol de la barre de lecture) : l'image clé la plus proche avant t, petite (160 px de haut),
   une seule à la fois (la précédente est abandonnée), gardée en mémoire */
const THUMB = { proc: null, cache: new Map() };
function thumb(ffmpeg, src, t, res) {
  const k = src + '|' + Math.round(t), c = THUMB.cache.get(k);
  const send = buf => { if (!buf || !buf.length) { res.statusCode = 204; return res.end(); } res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'max-age=3600'); res.end(buf); };
  if (c) return send(c);
  if (THUMB.proc) { try { THUMB.proc.kill('SIGKILL'); } catch (e) {} }
  // vignette : un seul cœur, priorité minimale (le reste du PC et la lecture passent avant)
  const ff = THUMB.proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-skip_frame', 'nokey', '-noaccurate_seek', '-ss', String(t), '-rw_timeout', '15000000', '-i', src,
    '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=-2:160', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', 'pipe:1'], { windowsHide: true });
  try { if (ff.pid) os.setPriority(ff.pid, os.constants.priority.PRIORITY_LOW); } catch (e) {}
  const parts = []; let done = false;
  ff.stdout.on('data', b => parts.push(b));
  const end = () => { if (done) return; done = true; if (THUMB.proc === ff) THUMB.proc = null; const buf = Buffer.concat(parts);
    if (buf.length) { THUMB.cache.set(k, buf); if (THUMB.cache.size > 300) THUMB.cache.delete(THUMB.cache.keys().next().value); } send(buf); };
  ff.on('exit', end); ff.on('error', end);
  res.on('close', () => { if (!done) { try { ff.kill('SIGKILL'); } catch (e) {} } });
  setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 15000);
}
/* Top SensCritique de l'année, lu depuis ce PC à la demande de l'utilisateur : page « Les meilleures séries de 2026 »
   retrouvée par la recherche du site, puis lue (__NEXT_DATA__ › __APOLLO_STATE__). Gardé 12 h en mémoire. */
const SCT = new Map();
async function scTop(k, y, id, sl) {
  const poll = /^\d{3,9}$/.test(id || '') && /^[A-Za-z0-9_]{3,120}$/.test(sl || '');   // un classement précis (« Les meilleurs films d'horreur »…)
  if (!poll && ((k !== 'films' && k !== 'series') || !(y >= 2000 && y <= 2100))) return { error: 'paramètres', items: [] };
  const ck = poll ? 'p' + id : k + y, c = SCT.get(ck); if (c && Date.now() - c.at < 12 * 3600e3) return c.data;
  const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'Accept-Language': 'fr-FR,fr;q=0.9' };
  const slug = k === 'films' ? 'les_meilleurs_films_de_' + y : 'les_meilleures_series_de_' + y, out = { url: '', items: [] };
  try {
    let m = poll ? [0, id] : null;
    if (!poll) { const q = k === 'films' ? 'meilleurs films de ' + y : 'meilleures séries de ' + y;
      const st = await (await fetch('https://www.senscritique.com/search?query=' + encodeURIComponent(q), { headers: UA, signal: AbortSignal.timeout(20000) })).text();
      m = new RegExp('/top/resultats/' + slug + '/(\\d+)').exec(st); }
    if (m) {
      out.url = 'https://www.senscritique.com/top/resultats/' + (poll ? sl : slug) + '/' + m[1];
      const html = await (await fetch(out.url, { headers: UA, signal: AbortSignal.timeout(20000) })).text();
      const nd = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      const ap = nd ? ((JSON.parse(nd[1]).props || {}).pageProps || {}).__APOLLO_STATE__ || {} : {};
      const poll = ap['Poll:' + m[1]] || {}, refs = poll.minimalProducts || poll.products || [];
      out.items = refs.map(r => { const x = ap[r && r.__ref] || {}; if (!x.title) return null; return { t: x.title, o: x.originalTitle || '', d: x.dateRelease || x.frenchReleaseDate || '', r: x.rating || 0, p: (x.medias && x.medias.picture) || '' }; }).filter(Boolean).slice(0, 100);
    } else out.error = 'page du top introuvable';
  } catch (e) { out.error = String(e && e.message || e); }
  if (out.items.length) SCT.set(ck, { at: Date.now(), data: out });
  return out;
}
/* Note SensCritique d'un titre (affiches de Films & séries) : page de recherche de SensCritique lue depuis ce PC (le site
   refuse les serveurs), fiche retrouvée par son titre (français ou original), son année et son type. Une demande toutes les
   1,5 s au plus, 400 par jour ; refus du site (403, 429) : plus rien pendant 6 h. Gardé 30 jours (introuvable : 7 jours). */
const SCN = new Map(), SCNQ = { p: Promise.resolve(), day: '', n: 0, stop: 0 };
const scNrm = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' et ').replace(/[^a-z0-9]+/g, ' ').trim();
/* Titres similaires de JustWatch (France), pour Notre sélection : fiche retrouvée par son titre puis son numéro TMDB, puis
   ses « titres similaires ». Accès du site de JustWatch (pas d'accès officiel ouvert), lu ici car il refuse les pages web
   (CORS) ; gardé 7 jours en mémoire, 4 titres à la fois au plus. */
const JWC = new Map(), JWS = { n: 0, q: [] };
async function jwGql(query, variables) {
  const r = await fetch('https://apis.justwatch.com/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('JustWatch ' + r.status); const j = await r.json(); if (j.errors && !j.data) throw new Error('JustWatch : ' + ((j.errors[0] || {}).message || 'erreur')); return j.data;
}
function jwSimilar(t, o, tm, k) {
  const key = k + tm, c = JWC.get(key); if (c && Date.now() - c.at < 7 * 864e5) return Promise.resolve(c.d);
  const run = async () => {
    const ty = k === 's' ? 'SHOW' : 'MOVIE'; let id = '';
    for (const q of [...new Set([t, o].filter(Boolean))]) {
      const d = await jwGql('query($c:Country!,$q:String!){popularTitles(country:$c,first:8,filter:{searchQuery:$q}){edges{node{id objectType content(country:$c,language:"fr"){externalIds{tmdbId}}}}}}', { c: 'FR', q });
      const hit = ((((d || {}).popularTitles || {}).edges) || []).map(e => e.node).find(n => n && n.objectType === ty && String(((n.content || {}).externalIds || {}).tmdbId) === String(tm));
      if (hit) { id = hit.id; break; }
    }
    let out = [];
    if (id) {
      const f = 'similarTitlesV2(country:$c,first:40){edges{node{objectType content(country:$c,language:"fr"){title originalTitle originalReleaseYear externalIds{tmdbId} scoring{tmdbScore imdbVotes}}}}}';
      const d = await jwGql('query($c:Country!,$id:ID!){node(id:$id){... on Movie{' + f + '} ... on Show{' + f + '}}}', { c: 'FR', id });
      out = ((((d || {}).node || {}).similarTitlesV2 || {}).edges || []).map(e => e.node).filter(n => n && n.content && n.content.externalIds && n.content.externalIds.tmdbId)
        .map(n => { const x = n.content, sc = x.scoring || {}; return { k: (n.objectType === 'SHOW' ? 's' : 'm') + x.externalIds.tmdbId, t: x.title || '', o: x.originalTitle || '', y: +x.originalReleaseYear || 0, v: +sc.tmdbScore || 0, n: +sc.imdbVotes || 0 }; });
    }
    const d = { ok: 1, found: !!id, l: out }; JWC.set(key, { at: Date.now(), d }); return d;
  };
  return (async () => { while (JWS.n >= 4) await new Promise(r => JWS.q.push(r)); JWS.n++;
    try { return await run(); } finally { JWS.n--; const nx = JWS.q.shift(); if (nx) nx(); } })();
}
/* TasteDive : titres similaires (noms), avec la clé personnelle donnée par la page ; gardé 7 jours en mémoire */
const TDC = new Map();
async function tdSimilar(q, k, key) {
  const ck = k + '|' + q.toLowerCase(), c = TDC.get(ck); if (c && Date.now() - c.at < 7 * 864e5) return c.d;
  const ty = k === 's' ? 'show' : 'movie';
  const r = await fetch('https://tastedive.com/api/similar?q=' + encodeURIComponent(ty + ':' + q) + '&type=' + ty + '&limit=20&k=' + encodeURIComponent(key), { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('TasteDive ' + r.status);
  const j = await r.json(), S = j.similar || j.Similar || {}, L = S.results || S.Results || [];
  if (j.error || j.Error) throw new Error('TasteDive : ' + (j.error || j.Error));
  const d = { ok: 1, l: L.map(x => x.name || x.Name).filter(Boolean) }; TDC.set(ck, { at: Date.now(), d }); return d;
}
async function scSearch(q) {
  const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'Accept-Language': 'fr-FR,fr;q=0.9' };
  const r = await fetch('https://www.senscritique.com/search?query=' + encodeURIComponent(q), { headers: UA, signal: AbortSignal.timeout(20000) });
  if (r.status === 403 || r.status === 429) { SCNQ.stop = Date.now() + 6 * 3600e3; throw new Error('SensCritique refuse (' + r.status + ')'); }
  const html = await r.text(), nd = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html); if (!nd) return [];
  // toutes les fiches présentes dans la page (titre et note), où qu'elles soient rangées
  const out = [], walk = (x, d) => { if (!x || typeof x !== 'object' || d > 12) return; if (Array.isArray(x)) { x.forEach(y => walk(y, d + 1)); return; }
    if (typeof x.title === 'string' && (x.rating != null || x.yearOfProduction != null || x.dateRelease)) out.push(x);
    for (const k in x) if (x[k] && typeof x[k] === 'object') walk(x[k], d + 1); };
  try { walk(JSON.parse(nd[1]), 0); } catch (e) {}
  return out;
}
function scNote(t, o, y, k) {
  const key = [scNrm(t), scNrm(o), y || 0, k].join('|'), c = SCN.get(key);
  if (c && Date.now() - c.at < (c.d.r ? 30 : 7) * 864e5) return Promise.resolve(c.d);
  if (Date.now() < SCNQ.stop) return Promise.resolve({ wait: 1 });
  const today = new Date().toISOString().slice(0, 10); if (SCNQ.day !== today) { SCNQ.day = today; SCNQ.n = 0; }
  if (SCNQ.n >= 400) return Promise.resolve({ wait: 1 });
  SCNQ.n++;
  const run = async () => {
    await new Promise(r => setTimeout(r, 1500));
    const names = [scNrm(t), scNrm(o)].filter(Boolean), ser = k === 's';
    let best = null;
    for (const q of [...new Set([o, t].filter(Boolean))]) {
      const L = await scSearch(q);
      const yy = x => +String(x.yearOfProduction || x.dateRelease || x.frenchReleaseDate || '').slice(0, 4) || 0;
      const isSer = x => /serie|tvshow|tv_show/i.test(String(x.universe || x.type || x.__typename || '')) || x.universe === 4;
      const ok = L.filter(x => names.includes(scNrm(x.title)) || names.includes(scNrm(x.originalTitle)))
        .filter(x => !y || !yy(x) || Math.abs(yy(x) - y) <= 1)
        .sort((a, b) => (isSer(b) === ser) - (isSer(a) === ser) || (+(b.rating || 0) > 0) - (+(a.rating || 0) > 0));
      if (ok.length) { best = ok[0]; break; }
    }
    const st = best && (best.stats || {}), d = best ? { r: +best.rating || 0, n: +(st.ratingCount || best.ratingCount || 0) || 0, u: best.url ? 'https://www.senscritique.com' + best.url : '' } : { r: 0 };
    SCN.set(key, { at: Date.now(), d }); return d;
  };
  const p = SCNQ.p.then(run, run); SCNQ.p = p.catch(() => {}); return p;
}
// Image clé d'où ffmpeg partira réellement pour un départ à ss secondes (même recherche que /remux, qui doit recevoir le même
// ss), en secondes depuis le début du film (moment d'affichage) ; null si on ne la trouve pas
function seekPoint(ffmpeg, src, ss) {
  return new Promise(resolve => {
    if (!ss) return resolve(0);
    const ff = spawn(ffmpeg, ['-hide_banner', '-copyts', '-noaccurate_seek', '-ss', String(ss), '-rw_timeout', '20000000', '-i', src, '-map', '0:v:0', '-c', 'copy', '-frames:v', '1', '-f', 'framecrc', '-'], { windowsHide: true });
    let out = '', err = '', done = false;
    const end = () => {
      if (done) return; done = true;
      const tb = /#tb 0:\s*(\d+)\/(\d+)/.exec(out), pk = /^0,\s*(-?\d+),\s*(-?\d+)/m.exec(out), st = /start:\s*(-?[\d.]+)/.exec(err);
      if (!tb || !pk) return resolve(null);
      const kf = +pk[2] * +tb[1] / +tb[2] - (st ? +st[1] : 0);
      resolve(isFinite(kf) && kf <= ss + 0.5 && kf > ss - 60 ? Math.max(0, Math.round(kf * 1000) / 1000) : null);
    };
    ff.stdout.on('data', b => { out += b; }); ff.stderr.on('data', b => { err += b; });
    ff.on('exit', end); ff.on('error', () => { done = true; resolve(null); });
    setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 25000);
  });
}

/* VLC en coulisse, pour les serveurs qui refusent ffmpeg mais acceptent VLC. VLC est arrêté dès que la page
   ferme la connexion, et ceux encore ouverts le sont quand l'appli se ferme. */
const VLCS = new Set();
process.on('exit', () => VLCS.forEach(v => { try { v.kill('SIGKILL'); } catch (e) {} }));
// VLC lit la source (il passe là où ffmpeg est refusé) à partir de ss secondes et écrit le film tel quel (image et
// toutes les pistes audio, sans sous-titres) en MPEG-TS sur sa sortie standard, que ffmpeg reprend ensuite en local.
function vlcSource(vlcPath, src, ss, log) {
  const lg = log ? ['--file-logging', '--logfile=' + log, '--log-verbose=1'] : ['--quiet'];
  const args = ['-I', 'dummy', ...lg, '--no-video-title-show', '--network-caching=3000', '--play-and-exit', '--no-spu',
    src, ':start-time=' + Math.max(0, ss || 0), ':sout=#std{access=file,mux=ts,dst=-}', ':sout-all'];
  const vlc = spawn(vlcPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  VLCS.add(vlc); vlc.on('exit', () => VLCS.delete(vlc)); vlc.on('error', () => {});
  vlc.stop = () => { try { vlc.kill('SIGKILL'); } catch (e) {} };
  return vlc;
}
// ffmpeg branché sur la sortie de VLC (au lieu de lire le serveur lui-même)
function viaVlc(ff, vlc) {
  ff.stdin.on('error', () => {}); vlc.stdout.on('error', () => {});
  vlc.stdout.pipe(ff.stdin);
  ff.on('exit', () => vlc.stop()); vlc.on('exit', () => { try { ff.stdin.end(); } catch (e) {} });
}

/* Client torrent dans un processus à part (Node d'Electron, priorité basse) : son travail (connexions, disque, contrôle des
   morceaux) ne peut plus figer la fenêtre de l'appli ni le PC. Il sert /torrent/… sur son propre port, relayé ici ;
   relancé s'il s'arrête. */
const TP = { port: 0, child: null, wait: null };
const TLOCK = path.join(os.tmpdir(), 'lecteur-iptv-torrents', '.proc.json');
// journal commun (ranger.log, dans Paramètres) : démarrage du moteur torrent et demandes qui n'aboutissent pas
const tlog = m => { try { require('./ranger').log(m); } catch (e) {} };
// processus des torrents resté ouvert après une fermeture de l'appli (téléchargements en arrière-plan) : retrouvé et réutilisé
async function torrentAlive() {
  try { const o = JSON.parse(fs.readFileSync(TLOCK, 'utf8')); if (!o.pid || !o.port) return 0; process.kill(o.pid, 0);
    const j = await new Promise(r => { const q = http.get({ host: '127.0.0.1', port: o.port, path: '/torrent/ping', timeout: 2000 }, s => { let b = ''; s.on('data', d => b += d); s.on('end', () => { try { r(JSON.parse(b)); } catch (e) { r(null); } }); }); q.on('error', () => r(null)); q.on('timeout', () => { q.destroy(); r(null); }); });
    let v = ''; try { v = require('./package.json').version; } catch (e) {}
    // autre version de l'appli (mise à jour depuis) : arrêté, l'actuel reprend ses téléchargements (notés sur le disque)
    if (j && j.ok && j.v && v && j.v !== v) { try { process.kill(o.pid); } catch (e) {} await new Promise(r => setTimeout(r, 1500)); return 0; }
    if (j && j.ok) { TP.ext = o.pid; tlog('moteur torrent resté ouvert retrouvé (version ' + (j.v || '?') + ')'); return o.port; }
    if (!j) tlog('moteur torrent resté ouvert mais muet : un nouveau est démarré'); } catch (e) {}
  return 0;
}
// processus réutilisé : interrogé régulièrement (il sait ainsi que l'appli est là et ne s'arrête pas)
setInterval(() => { if (TP.port && TP.ext) { const q = http.get({ host: '127.0.0.1', port: TP.port, path: '/torrent/ping', timeout: 3000 }, s => s.resume()); q.on('error', () => { TP.port = 0; TP.ext = 0; }); q.on('timeout', () => q.destroy()); } }, 60e3);
function torrentProc() {
  if (TP.port && ((TP.child && TP.child.exitCode === null) || TP.ext)) return Promise.resolve(TP.port);
  if (TP.wait) return TP.wait;
  TP.wait = torrentAlive().then(p => { if (p) { TP.port = p; TP.wait = null; return p; } return torrentFork(); });
  return TP.wait;
}
function torrentFork() {
  return new Promise((resolve, reject) => {
    const child = cp.fork(path.join(__dirname, 'torrent-proc.js'), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
      /* détaché : sous Windows, Node rattache les processus qu'il lance à un groupe arrêté avec lui ; le moteur était donc tué
         à la fermeture de l'appli, au lieu de finir les téléchargements commencés (et l'icône près de l'horloge n'apparaissait pas) */
      detached: true, env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }) });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) {}
    let ok = false, errTxt = ''; const t0 = Date.now();
    // sortie d'erreur du moteur (gardée : la cause d'un arrêt au démarrage, montrée à l'écran et notée au journal)
    if (child.stderr) child.stderr.on('data', d => { errTxt = (errTxt + d).slice(-3000); });
    const t = setTimeout(() => { TP.wait = null; tlog('moteur torrent : pas de réponse en 20 s'); try { child.kill(); } catch (e) {} reject(new Error('module torrent : pas de réponse')); }, 20000);
    child.on('message', m => { if (m && m.port) { ok = true; clearTimeout(t); TP.port = m.port; TP.child = child; TP.wait = null; tlog('moteur torrent démarré en ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s'); resolve(m.port); } });
    /* arrêté avant d'être prêt (erreur au démarrage) : la demande échoue avec un message, au lieu d'attendre sans fin (le délai
       de 20 s était annulé sans réponse) */
    child.on('exit', code => { if (TP.child === child) { TP.child = null; TP.port = 0; } TP.wait = null; clearTimeout(t);
      tlog('moteur torrent arrêté (code ' + code + ')' + (ok ? '' : ' avant d\'être prêt') + (errTxt ? ' : ' + errTxt.trim() : ''));
      const why = (errTxt.split('\n').map(l => l.trim()).find(l => /Error|error:|Cannot|EACCES|EPERM|ENOENT|EBUSY/.test(l)) || '').slice(0, 200);
      if (!ok) reject(new Error('module torrent arrêté au démarrage (code ' + code + ')' + (why ? ' : ' + why : ''))); });
    child.on('error', e => { TP.wait = null; clearTimeout(t); tlog('moteur torrent : ' + e.message); reject(e); });
  });
}
// appli fermée : le processus des torrents est prévenu (il confie ses torrents à qBittorrent puis s'arrête seul) ; tué tout de
// suite seulement pour une mise à jour (il bloquerait le remplacement des fichiers de l'appli)
process.on('exit', () => { try { if (TP.child) { if (process.env.LECTEUR_MAJ) TP.child.kill(); else TP.child.disconnect(); } else if (TP.ext && process.env.LECTEUR_MAJ) process.kill(TP.ext); } catch (e) {} });
function torrentProxy(req, res) {
  if (req.url.startsWith('/torrent/add')) tlog('ajout : demande reçue par l\'appli' + (TP.port ? '' : ' (démarrage du moteur torrent)'));
  torrentProc().then(port => {
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, r => {
      const h = Object.assign({}, r.headers, { 'access-control-allow-origin': '*' });
      res.writeHead(r.statusCode, h); r.pipe(res);
    });
    up.on('error', er => { if (req.url.startsWith('/torrent/add')) tlog('ajout : moteur torrent injoignable (' + er.message + ')'); if (TP.ext) { TP.port = 0; TP.ext = 0; } if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'module torrent injoignable' })); } else res.destroy(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }, e => { if (req.url.startsWith('/torrent/add')) tlog('ajout : moteur torrent indisponible (' + e.message + ')'); res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
}

/* Vrai début d'une émission en replay : les pubs françaises sont séparées par un court silence sur un carton uni (noir sur TF1 et
   Canal+, blanc sur France Télévisions, bleu ailleurs) ou au logo de la chaîne (M6, W9). mpv écrit dans un fichier ce qu'il a déjà
   reçu (« dump-cache » : pas de seconde connexion au serveur), ffmpeg y cherche ces cartons, puis le fichier est effacé.
   Réponse : { ok, dur, breaks: [{ from, to, n, open }], cuts, sil } en secondes depuis le début du fichier ; to = dernière coupure
   de la page de pub, open = la pub continue peut-être après la fin du fichier ; cuts : coupures retenues ; sil : nombre de silences. */
const CUT = { dir: path.join(os.tmpdir(), 'lecteur-mpv-cache'), busy: false };
function cutNew() {
  fs.mkdirSync(CUT.dir, { recursive: true });
  for (const f of fs.readdirSync(CUT.dir)) if (/^adcut-\w+\.mkv$/.test(f)) { try { fs.unlinkSync(path.join(CUT.dir, f)); } catch (e) {} }   // restes d'une analyse interrompue
  return path.join(CUT.dir, 'adcut-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.mkv');
}
function cutRun(ffmpeg, args) {
  return new Promise(resolve => {
    const ff = spawn(ffmpeg, ['-hide_banner', '-nostats', ...args, '-f', 'null', '-'], { windowsHide: true }); let t = '';
    const tm = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 90000), end = () => { clearTimeout(tm); resolve(t); };
    ff.stderr.on('data', d => { t += d; }); ff.on('close', end); ff.on('error', end);
  });
}
// coupures (secondes) → pages de pub : au moins 4 coupures, séparées de 3 à 48 s (2 suffisent si la lecture a
// commencé au milieu de la pub)
function cutGroups(cuts, dur) {
  const g = []; let c = null;
  for (const t of cuts) { if (c && t - c.to <= 48) { if (t - c.to >= 3) c.n++; c.to = t; } else g.push(c = { from: t, to: t, n: 1 }); }
  return g.filter(x => x.n >= (x.from < 48 ? 2 : 4)).map(x => ({ from: x.from, to: x.to, n: x.n, open: dur - x.to < 50 }));
}
/* silences pendant lesquels passe un carton : image différente de celles d'avant et d'après, et soit unie (quelle que soit la
   couleur), soit revue à au moins 2 autres silences (carton au logo). Un blanc dans une discussion (même plan avant et après) est écarté. */
const CARD = { w: 32, h: 18, fps: 25 };
function cutCards(ffmpeg, f, from, to, sil) {
  const N = CARD.w * CARD.h * 3, X = sil.map(x => ({ a: x[0], t: x[1], in: [], pre: null, post: null }));
  return new Promise(resolve => {
    const ff = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-threads', '3', '-ss', from.toFixed(2), '-t', (to - from).toFixed(2), '-i', f, '-map', '0:v:0', '-an',
      '-vf', `fps=${CARD.fps},scale=${CARD.w}:${CARD.h}:flags=area`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
    let rest = Buffer.alloc(0), n = 0, lo = 0, over = false;
    const frame = b => { const t = from + n++ / CARD.fps; while (lo < X.length && X[lo].t + 1.2 < t) lo++;
      for (let i = lo; i < X.length && X[i].a - 1.2 <= t; i++) { const x = X[i];
        if (t <= x.a - 0.6) x.pre = b; else if (t >= x.t + 0.6) { if (!x.post) x.post = b; } else if (t >= x.a - 0.12 && t <= x.t + 0.12 && x.in.length < 60) x.in.push(b); } };
    ff.stdout.on('data', d => { rest = rest.length ? Buffer.concat([rest, d]) : d; let o = 0; for (; o + N <= rest.length; o += N) frame(Buffer.from(rest.subarray(o, o + N))); rest = rest.subarray(o); });
    ff.stderr.on('data', () => {});
    const tm = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 120000);
    const end = () => { if (over) return; over = true; clearTimeout(tm);
      const diff = (a, b) => { let s = 0; for (let i = 0; i < N; i++) s += Math.abs(a[i] - b[i]); return s / N; };
      const flat = b => { for (let c = 0; c < 3; c++) { let m = 0, v = 0; for (let i = c; i < N; i += 3) m += b[i]; m /= N / 3; for (let i = c; i < N; i += 3) v += Math.abs(b[i] - m); if (v / (N / 3) > 5) return false; } return true; };
      X.forEach(x => { x.in = x.in.filter(b => (!x.pre || diff(b, x.pre) > 12) && (!x.post || diff(b, x.post) > 12)); x.ok = x.in.some(flat); });
      X.forEach(x => { if (x.ok || !x.in.length) return; let k = 0; for (const y of X) if (y !== x && Math.abs(y.t - x.t) < 400 && x.in.some(a => y.in.some(b => diff(a, b) < 5)) && ++k > 1) break; x.ok = k > 1; });
      resolve(X.filter(x => x.ok)); };
    ff.on('close', end); ff.on('error', end);
  });
}
async function adCut(ffmpeg, name) {
  const f = path.join(CUT.dir, name);
  try {
    // mpv a fini d'écrire quand la taille ne bouge plus
    let was = -1, same = 0; for (let k = 0; k < 60 && same < 3; k++) { await new Promise(r => setTimeout(r, 400)); let z = 0; try { z = fs.statSync(f).size; } catch (e) {} if (z && z === was) same++; else same = 0; was = z; }
    if (same < 3) return { ok: false, err: 'fichier absent' };
    // 1. le son, rapide : les silences
    const a = await cutRun(ffmpeg, ['-i', f, '-map', '0:a:0', '-vn', '-af', 'silencedetect=n=-50dB:d=0.04']);
    const d = a.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/), tm = [...a.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop(), h = m => m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0, dur = h(tm) || h(d);
    const sil = [...a.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)].map(m => [+m[1] - +m[2], +m[1]]).filter(x => x[1] - x[0] < 4);
    const near = cutGroups(sil.map(x => x[1]), dur); if (!near.length) return { ok: true, dur, breaks: [], cuts: [], sil: sil.length };
    // 2. l'image, seulement là où les silences se suivent comme dans une page de pub
    const from = Math.max(0, near[0].from - 3), to = near[near.length - 1].to + 3, S = sil.filter(x => x[1] > from && x[0] < to);
    const cuts = await cutCards(ffmpeg, f, from, to, S);
    return { ok: true, dur, breaks: cutGroups(cuts.map(c => c.t), dur), cuts: cuts.map(c => +c.t.toFixed(1)), sil: sil.length };
  } finally { try { fs.unlinkSync(f); } catch (e) {} }
}

module.exports = function startRemux(ffmpeg, findVlc) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      // Page chargée depuis Internet → serveur local : autorisations demandées par Chrome (CORS, accès au réseau local)
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Allow-Headers', '*');
      if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
      if (u.pathname === '/ping') return res.end('ok');
      /* Blocage par la box (DNS) : l'adresse du serveur IPTV est remplacée par celle d'une page d'avertissement. La vraie adresse
         est demandée à un DNS chiffré (Cloudflare, sinon Google), comme le font les autres applis IPTV.
         /dnsblock?h=hôte → { blocked } ; /px/<http|https>/<hôte[:port]>/<chemin> → le flux, relayé par ici avec la vraie adresse */
      if (u.pathname === '/dnsblock') {
        res.setHeader('Content-Type', 'application/json');
        const h0 = String(u.searchParams.get('h') || '').toLowerCase();
        if (!/^[a-z0-9.-]{1,253}$/.test(h0)) return res.end(JSON.stringify({ error: 'nom invalide' }));
        (async () => {
          const sys = await require('dns').promises.lookup(h0, { all: true }).then(l => l.map(x => x.address)).catch(() => []);
          const doh = await dohA(h0).catch(() => []);
          const bad = a => /^(0\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fe80)/.test(a);
          const blocked = !!doh.length && (!sys.length || sys.every(bad) || !sys.some(a => doh.includes(a)));
          res.end(JSON.stringify({ blocked, sys, doh }));
        })().catch(e => res.end(JSON.stringify({ error: e.message })));
        return;
      }
      if (u.pathname.startsWith('/px/')) { pxServe(req, res, u); return; }
      // Prowlarr installé sur ce PC : adresse et clé lues dans son config.xml (l'appli le règle toute seule)
      if (u.pathname === '/arr/conf') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(arrConf())); }
      /* Accès à distance (voir distServe) : réglé depuis la page du lecteur sur ce PC seulement. GET → état et clé ;
         POST { on, regen } → activé / coupé, nouvelle clé. POST /jf/conf { url, token } : Jellyfin rafraîchi après un rangement */
      // Tailscale sur ce PC : état (GET) et réparation (POST), depuis la page du lecteur sur ce PC seulement (voir tsFix)
      if (u.pathname === '/tailscale') {
        const o0 = String(req.headers.origin || '');
        if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { res.statusCode = 403; return res.end('refusé'); }
        res.setHeader('Content-Type', 'application/json');
        (req.method === 'POST' ? tsFix(+u.searchParams.get('jf') || 8096) : tsState()).then(j => res.end(JSON.stringify(j)), e => res.end(JSON.stringify({ error: e.message })));
        return;
      }
      if (u.pathname === '/distance' || u.pathname === '/jf/conf') {
        const o0 = String(req.headers.origin || '');
        if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { res.statusCode = 403; return res.end('refusé'); }
        res.setHeader('Content-Type', 'application/json');
        const body = () => new Promise(r => { const b = []; req.on('data', d => b.push(d)); req.on('end', () => { try { r(JSON.parse(Buffer.concat(b).toString() || '{}')); } catch (e) { r({}); } }); });
        if (u.pathname === '/jf/conf') { if (req.method !== 'POST') { res.statusCode = 405; return res.end('{}'); }
          body().then(b => { const o = distRead(); o.jf = /^https?:\/\//.test(b.url || '') && b.token ? { url: String(b.url).replace(/\/+$/, ''), token: String(b.token) } : null; distWrite(o); res.end('{"ok":true}'); }); return; }
        if (req.method === 'POST') { body().then(b => { const o = distRead(); o.on = !!b.on; if (!o.key || b.regen) o.key = require('crypto').randomBytes(18).toString('base64url');
          distWrite(o); distApply(srv); setTimeout(() => res.end(JSON.stringify({ on: o.on, key: o.key, port: D_PORT, up: !!DSRV })), 300); }); return; }
        const o = distRead(); return res.end(JSON.stringify({ on: !!o.on, key: o.key || '', port: D_PORT, up: !!DSRV, jf: !!o.jf }));
      }
      // installation ou mise à jour de la médiathèque (script PowerShell livré avec l'appli, fenêtre visible, droits demandés
      // par Windows) ; seulement depuis la page du lecteur
      if (u.pathname === '/outils/mediatheque' && req.method === 'POST') {
        const o = String(req.headers.origin || '');
        if (o && !/^https:\/\/(www\.)?franceinfoplanning\.com$/.test(o)) { res.statusCode = 403; return res.end('refusé'); }
        const ps = require('path').join(__dirname, '..', 'mediatheque', 'installer.ps1');
        if (!require('fs').existsSync(ps)) { res.statusCode = 404; return res.end('script absent'); }
        try { require('child_process').spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps], { detached: true, stdio: 'ignore', windowsHide: false }).unref(); res.end('ok'); }
        catch (e) { res.statusCode = 500; res.end(String(e.message || e)); }
        return;
      }
      // comme nslookup : vrai nom derrière un alias (CNAME) et adresses, pour les exceptions du VPN (serveur IPTV refusé)
      if (u.pathname === '/dns') {
        const dns = require('dns').promises, h0 = String(u.searchParams.get('h') || '').toLowerCase();
        res.setHeader('Content-Type', 'application/json');
        if (!/^[a-z0-9.-]{1,253}$/.test(h0)) return res.end(JSON.stringify({ error: 'nom invalide' }));
        (async () => {
          const alias = []; let name = h0;
          for (let k = 0; k < 5; k++) { const c = await dns.resolveCname(name).catch(() => null); if (!c || !c[0]) break; alias.push(c[0]); name = c[0]; }
          let ips = await dns.resolve4(name).catch(() => []);
          // secours (Windows, VPN) : nslookup, comme à la main ; « Nom / Name » = vrai serveur, puis ses adresses
          if (!alias.length && process.platform === 'win32') {
            const out = await new Promise(r => require('child_process').execFile('nslookup', [h0], { windowsHide: true, timeout: 6000 }, (e, so) => r(String(so || ''))));
            const ans = out.split(/\r?\n/), i = ans.findIndex(l => /^\s*(Nom|Name)\s*:/i.test(l));
            if (i >= 0) {
              const real = ans[i].split(':').slice(1).join(':').trim().toLowerCase();
              if (real && real !== h0) { alias.push(real); name = real; }
              for (let k = i + 1; k < ans.length && !/^\s*(Aliases|Alias)\s*:/i.test(ans[k]); k++) (ans[k].match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) || []).forEach(x => { if (!ips.includes(x)) ips.push(x); });
            }
          }
          if (!ips.length) ips = (await dns.lookup(name, { all: true, family: 4 }).catch(() => [])).map(x => x.address);   // secours : résolveur de Windows
          res.end(JSON.stringify({ host: h0, alias, ips }));
        })().catch(e => res.end(JSON.stringify({ error: e.message })));
        return;
      }
      if (u.pathname === '/subs') {                                // sous-titres extraits jusqu'ici (le fichier grandit pendant la lecture)
        const f = SUBS.get(u.searchParams.get('id') || '');
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
        return fs.readFile(f || '', (e, b) => res.end(e ? 'WEBVTT\n' : b));
      }
      if (u.pathname.startsWith('/torrent/')) return torrentProxy(req, res);   // torrents fournis par l'utilisateur (processus séparé)
      if (u.pathname === '/tdsim') { tdSimilar(u.searchParams.get('q') || '', u.searchParams.get('k') === 's' ? 's' : 'm', u.searchParams.get('key') || '').then(j => j, e => ({ error: e.message })).then(j => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Access-Control-Allow-Origin', '*'); res.end(JSON.stringify(j)); }); return; }
      if (u.pathname === '/jwsim') { jwSimilar(u.searchParams.get('t') || '', u.searchParams.get('o') || '', +u.searchParams.get('tm') || 0, u.searchParams.get('k') === 's' ? 's' : 'm').then(j => j, e => ({ error: e.message })).then(j => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Access-Control-Allow-Origin', '*'); res.end(JSON.stringify(j)); }); return; }
      if (u.pathname === '/scnote') { scNote(u.searchParams.get('t') || '', u.searchParams.get('o') || '', +u.searchParams.get('y') || 0, u.searchParams.get('k') === 's' ? 's' : 'm').then(j => j, e => ({ error: e.message })).then(j => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Access-Control-Allow-Origin', '*'); res.end(JSON.stringify(j)); }); return; }
      if (u.pathname === '/sctop') { scTop(u.searchParams.get('k'), +u.searchParams.get('y'), u.searchParams.get('id'), u.searchParams.get('s')).then(j => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Access-Control-Allow-Origin', '*'); res.end(JSON.stringify(j)); }); return; }
      if (u.pathname === '/adcut') {   // sans « f » : nom du fichier à donner à mpv ; avec : analyse
        const f = u.searchParams.get('f') || '', out = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
        if (CUT.busy || (f && !/^adcut-\w+\.mkv$/.test(f))) return out({ ok: false, err: 'occupé' });
        if (!f) { try { const p = cutNew(); out({ ok: true, path: p, f: path.basename(p) }); } catch (e) { out({ ok: false, err: String(e.message) }); } return; }
        CUT.busy = true; adCut(ffmpeg, f).catch(e => ({ ok: false, err: String(e.message) })).then(o => { CUT.busy = false; out(o); });
        return;
      }
      if (u.pathname === '/vlcinfo') { Promise.resolve(findVlc ? findVlc() : '').then(p => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: !!p })); }); return; }
      const src = u.searchParams.get('url') || '';
      if (!/^https?:\/\//i.test(src)) { res.statusCode = 400; return res.end(); }
      const via = u.searchParams.get('via') === 'vlc';
      if (via) {                                                   // même chemin, mais le film arrive par VLC
        Promise.resolve(findVlc ? findVlc() : '').then(p => {
          if (!p) { res.statusCode = 501; return res.end('vlc absent'); }
          if (u.pathname === '/probe') return probe(ffmpeg, src, p).then(j => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(j)); });
          if (u.pathname === '/remux') return remux(u, src, req, res, p);
          if (u.pathname === '/live') return live(src, req, res, p);
          res.statusCode = 404; res.end();
        });
        return;
      }
      if (u.pathname === '/live') return live(src, req, res, '');
      if (u.pathname === '/probe') {
        probe(ffmpeg, src).then(j => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(j)); });
        return;
      }
      if (u.pathname === '/thumb') return thumb(ffmpeg, src, Math.max(0, +u.searchParams.get('t') || 0), res);
      if (u.pathname === '/seekpt') { seekPoint(ffmpeg, src, Math.max(0, +u.searchParams.get('ss') || 0)).then(kf => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ kf })); }); return; }
      if (u.pathname !== '/remux') { res.statusCode = 404; return res.end(); }
      remux(u, src, req, res, '');
    });
    function remux(u, src, req, res, vlcPath) {
      const ss = Math.max(0, +u.searchParams.get('ss') || 0), a = Math.max(0, +u.searchParams.get('a') || 0);
      const enc = u.searchParams.get('v') === 'enc', hevc = u.searchParams.get('hevc') === '1';
      const args = ['-hide_banner', '-loglevel', 'error'];
      if (vlcPath) args.push('-f', 'mpegts', '-i', 'pipe:0');      // VLC a déjà démarré à ss secondes
      else {
        args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
        // image gardée telle quelle : elle ne peut partir que d'une image clé (jusqu'à ~10 s avant ss) ; sans
        // « noaccurate_seek », le son partait de ss et un trou au début de la piste son décalait le son de cet écart.
        // Le son part donc de la même image clé (la page demande d'abord laquelle à /seekpt, pour afficher la bonne position)
        if (ss) args.push(...(enc ? [] : ['-noaccurate_seek']), '-ss', String(ss));
        args.push('-i', src);
      }
      // par VLC, l'ordre des pistes audio peut changer d'une fois à l'autre : piste choisie par sa langue quand elle est connue
      const al = (u.searchParams.get('al') || '').toLowerCase();
      args.push('-map', '0:v:0', '-map', vlcPath && /^[a-z]{2,3}$/.test(al) ? '0:a:m:language:' + al + '?' : '0:a:' + a + '?', '-sn', '-dn');
      // image reconvertie (carte graphique qui ne lit pas le format, souvent du H.265 4K) : ramenée à 1080p au plus, et deux
      // cœurs du processeur laissés libres (une conversion 4K en temps réel occupait tout le processeur et figeait le PC)
      if (enc) args.push('-vf', "scale='min(1920,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-threads', String(Math.max(2, os.cpus().length - 2)));
      else { args.push('-c:v', 'copy'); if (hevc) args.push('-tag:v', 'hvc1'); }
      // décalage du son choisi dans le lecteur (ms) : positif = son retardé, négatif = son avancé
      const ad = Math.max(-10000, Math.min(10000, Math.round(+u.searchParams.get('ad') || 0)));
      if (ad) args.push('-af', 'asetpts=PTS' + (ad > 0 ? '+' : '-') + (Math.abs(ad) / 1000) + '/TB');
      args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1');
      // Sous-titres intégrés : seconde sortie, en WebVTT dans un fichier temporaire lu par la page au fil de la lecture
      const sIdx = u.searchParams.get('s'), sid = u.searchParams.get('sid');
      let subFile = '';
      if (sIdx != null && sIdx !== '' && sid && /^[\w-]{4,40}$/.test(sid)) {
        subFile = path.join(os.tmpdir(), 'lecteur-iptv-' + sid + '.vtt');
        try { fs.writeFileSync(subFile, 'WEBVTT\n'); } catch (e) {}
        SUBS.set(sid, subFile);
        // calés sur l'image clé de départ (kf, donnée par la page) comme le film : sinon ffmpeg cale ce fichier sur le premier
        // sous-titre qui suit le point de départ, et les sous-titres arrivaient décalés (jusqu'à plusieurs secondes)
        const kf = +u.searchParams.get('kf'), so = ss && kf >= 0 && kf <= ss && u.searchParams.get('kf') !== null ? ss - kf : 0;
        args.push('-map', '0:s:' + (+sIdx), ...(so ? ['-output_ts_offset', String(so)] : []), '-avoid_negative_ts', 'disabled', '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', '-y', subFile);
      }
      const ff = spawn(ffmpeg, args, { windowsHide: true });
      if (vlcPath) viaVlc(ff, vlcSource(vlcPath, src, ss));
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
      ff.stdout.pipe(res);
      ff.stderr.on('data', () => {});
      const kill = () => { try { ff.kill('SIGKILL'); } catch (e) {} if (subFile) setTimeout(() => { fs.unlink(subFile, () => {}); SUBS.delete(sid); }, 60000); };
      req.on('close', kill); res.on('close', kill);
      ff.on('exit', () => { try { res.end(); } catch (e) {} });
    }
    // Chaîne en direct dont le son (Dolby Digital AC-3 / E-AC-3) n'est pas lu par Chromium : image gardée telle quelle,
    // son converti en AAC stéréo, flux MPEG-TS lu par la page (mpegts.js)
    function live(src, req, res, vlcPath) {
      const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt'];
      if (vlcPath) args.push('-f', 'mpegts', '-i', 'pipe:0');
      else {
        args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5');
        // flux .ts (ou chaîne Xtream sans extension) : format imposé, certains serveurs l'annoncent mal
        if (!/\.m3u8(\?|$)/i.test(src)) args.push('-f', 'mpegts');
        args.push('-i', src);
      }
      args.push('-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-c:v', 'copy', '-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-f', 'mpegts', 'pipe:1');
      const ff = spawn(ffmpeg, args, { windowsHide: true });
      if (vlcPath) viaVlc(ff, vlcSource(vlcPath, src, 0));
      ff.stderr.on('data', () => {});
      ff.stdout.once('data', b => { if (res.writableEnded) return; res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' }); res.write(b); ff.stdout.pipe(res); });
      const kill = () => { try { ff.kill('SIGKILL'); } catch (e) {} };
      req.on('close', kill); res.on('close', kill);
      ff.on('exit', () => { if (!res.headersSent) { res.statusCode = 502; res.end(); } else try { res.end(); } catch (e) {} });
      ff.on('error', () => { if (!res.headersSent) { res.statusCode = 500; res.end(); } });
    }
    srv.listen(0, '127.0.0.1', () => { resolve(srv.address().port); distApply(srv); });
  });
};

/* ---------- Accès à distance (réseau privé Tailscale) ----------
   Désactivé par défaut. Activé (Paramètres du lecteur sur ce PC) : un second port FIXE, sur ce PC seulement (127.0.0.1), que
   Tailscale relaie à vos appareils (« tailscale serve --bg --https=8443 http://127.0.0.1:47390 »). Chaque demande doit porter
   la clé (en-tête X-Lecteur-Cle) ; seules quelques actions passent : recherche dans Prowlarr, envoi d'un torrent à qBittorrent
   (mêmes règles que sur le PC : refusé VPN coupé), liste et pause des téléchargements. Rien d'autre (ni lecture, ni réglages). */
function arrConf() {
  const env = process.env, out = {};
  for (const [n, port] of [['Prowlarr', 9696], ['Radarr', 7878], ['Sonarr', 8989]]) {
    for (const d of [env.ProgramData || 'C:\\ProgramData', env.LOCALAPPDATA, env.APPDATA].filter(Boolean)) {
      let x; try { x = fs.readFileSync(path.join(d, n, 'config.xml'), 'utf8'); } catch (e) { continue; }
      const tag = t => { const m = new RegExp('<' + t + '>([^<]*)</' + t + '>', 'i').exec(x); return m ? m[1].trim() : ''; };
      const key = tag('ApiKey'), base = tag('UrlBase').replace(/^\/+|\/+$/g, '');
      if (key) { out[n.toLowerCase()] = { url: 'http://127.0.0.1:' + (+tag('Port') || port) + (base ? '/' + base : ''), key }; break; }
    }
  }
  return out;
}
/* Tailscale (regarder à distance) : réglages qui le font cohabiter avec le VPN — ni DNS ni routes de Tailscale (ils prenaient la
   main sur le trafic du PC : VPN « connecté » sans tunnel), pas de sortie par un autre appareil — et relais vers Jellyfin et
   vers l'accès à distance de l'appli (« tailscale serve »). Rien d'autre : ni connexion au compte, ni clé */
function tsExe() {
  const env = process.env;
  for (const d of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']].filter(Boolean)) { const f = path.join(d, 'Tailscale', 'tailscale.exe'); if (fs.existsSync(f)) return f; }
  return process.platform === 'win32' ? '' : 'tailscale';
}
const tsRun = args => new Promise(r => { const f = tsExe(); if (!f) return r({ code: -1, out: '', err: 'Tailscale n\'est pas installé' });
  cp.execFile(f, args, { timeout: 20000, windowsHide: true }, (e, out, err) => r({ code: e ? (e.code || 1) : 0, out: String(out || ''), err: String(err || (e ? (e.killed ? 'pas de réponse en 20 s' : e.message) : '') || '') })); });
async function tsState() {
  if (!tsExe()) return { installed: false };
  const st = await tsRun(['status', '--json']); let j = null; try { j = JSON.parse(st.out); } catch (e) {}
  const sv = await tsRun(['serve', 'status']);
  const self = (j && j.Self) || {}, prefs = await tsRun(['debug', 'prefs']); let p = null; try { p = JSON.parse(prefs.out); } catch (e) {}
  return { installed: true, state: (j && j.BackendState) || (st.err ? 'bloqué' : ''), online: !!self.Online, name: String(self.DNSName || '').replace(/\.$/, ''),
    serve: !/no serve config/i.test(sv.out + sv.err) && /8096|127\.0\.0\.1/.test(sv.out), dist: /8443/.test(sv.out),
    ok: p ? !p.CorpDNS && !p.RouteAll && !p.ExitNodeID : null, err: st.code ? (st.err || st.out).trim().slice(0, 200) : '' };
}
async function tsFix(jfPort) {
  if (!tsExe()) return { installed: false, steps: ['Tailscale n\'est pas installé sur ce PC'] };
  const steps = [], step = (t, r) => steps.push((r.code ? '✗ ' : '✓ ') + t + (r.code ? ' : ' + (r.err || r.out).trim().slice(0, 160) : ''));
  step('DNS et routes de Tailscale coupés (le VPN garde la main)', await tsRun(['set', '--exit-node=', '--accept-routes=false', '--accept-dns=false']));
  step('Relais vers Jellyfin', await tsRun(['serve', '--bg', String(jfPort > 0 && jfPort < 65536 ? jfPort : 8096)]));
  if (distRead().on) step('Relais vers l\'accès à distance (:8443)', await tsRun(['serve', '--bg', '--https=8443', 'http://127.0.0.1:' + D_PORT]));
  const st = await tsState();
  steps.push(st.online ? '✓ Tailscale en ligne' : '✗ Tailscale hors ligne (' + (st.state || st.err || 'état inconnu') + ') : VPN connecté, vérifiez les exceptions du VPN (CyberGhost : Smart Rules › exceptions)');
  return Object.assign(st, { steps });
}
const D_PORT = 47390, DIST = path.join(process.env.LOCALAPPDATA || os.homedir(), 'LecteurIPTVNatif', 'distance.json');
function distRead() { try { return JSON.parse(fs.readFileSync(DIST, 'utf8')) || {}; } catch (e) { return {}; } }
function distWrite(o) { try { fs.mkdirSync(path.dirname(DIST), { recursive: true }); fs.writeFileSync(DIST, JSON.stringify(o)); } catch (e) {} }
let DSRV = null;
function distApply(local) {
  const o = distRead();
  if (o.on && o.key && !DSRV) {
    const s0 = http.createServer((req, res) => distServe(req, res, local));
    s0.on('error', () => { if (DSRV === s0) DSRV = null; });
    s0.listen(D_PORT, '127.0.0.1'); DSRV = s0;
  } else if (!(o.on && o.key) && DSRV) { try { DSRV.close(); } catch (e) {} DSRV = null; }
}
const D_OK = /^\/(ping|torrent\/(keep|list|pause)|prw\/api\/v1\/(search|indexer))$/;
function distServe(req, res, local) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'X-Lecteur-Cle, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  const u = new URL(req.url, 'http://127.0.0.1'), o = distRead(), a = Buffer.from(String(req.headers['x-lecteur-cle'] || '')), b = Buffer.from(String(o.key || ''));
  if (!o.on || !b.length || a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"clé refusée"}'); }
  if (!D_OK.test(u.pathname)) { res.statusCode = 404; return res.end(); }
  if (u.pathname === '/ping') { res.setHeader('Content-Type', 'application/json'); let v = ''; try { v = require('./package.json').version; } catch (e) {} return res.end(JSON.stringify({ ok: true, v })); }
  if (u.pathname.startsWith('/prw/')) {
    const p = arrConf().prowlarr; if (!p) { res.writeHead(502, { 'Content-Type': 'application/json' }); return res.end('{"error":"Prowlarr introuvable sur le PC"}'); }
    const t = new URL(p.url + u.pathname.slice(4) + u.search);
    const up = http.request({ host: t.hostname, port: t.port, path: t.pathname + t.search, method: 'GET', headers: { 'X-Api-Key': p.key, Accept: 'application/json' }, timeout: 120000 },
      r => { res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' }); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"Prowlarr injoignable"}'); } else res.destroy(); });
    up.on('timeout', () => up.destroy()); up.end(); return;
  }
  local.emit('request', req, res);   // /torrent/keep, list, pause : le traitement habituel (VPN vérifié par le moteur)
}

/* ---------- DNS chiffré et relais (contournement du blocage DNS de la box) ---------- */
const DOH = new Map();
const PX_UA = 'LecteurIPTV/' + ((() => { try { return require('./package.json').version; } catch (e) { return process.env.LECTEUR_VER || '1'; } })()) + ' (Windows)';
async function dohA(host) {
  const c = DOH.get(host); if (c && Date.now() - c.at < 30 * 60e3) return c.ips;
  let ips = [];
  for (const base of ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']) {
    try {
      const r = await fetch(base + '?name=' + encodeURIComponent(host) + '&type=A', { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
      const j = await r.json(); ips = (j.Answer || []).filter(a => a.type === 1).map(a => a.data); if (ips.length) break;
    } catch (e) {}
  }
  if (ips.length) DOH.set(host, { at: Date.now(), ips });
  return ips;
}
function pxServe(req, res, u) {
  const m = /^\/px\/(https?)\/([^/]+)(\/.*)?$/.exec(u.pathname); if (!m) { res.statusCode = 400; return res.end(); }
  const self = 'http://' + req.headers.host + '/px/';
  const go = (proto, hostport, path, left) => {
    const [host, port] = hostport.split(':'), mod = require(proto === 'https' ? 'https' : 'http');
    // nom de l'appli auprès du serveur (comme mpv) : un nom de navigateur est souvent refusé par les serveurs IPTV
    const ua0 = String(req.headers['user-agent'] || ''), ua = !ua0 || /Mozilla|Chrome|Edg\//.test(ua0) ? PX_UA : ua0;
    const headers = { 'User-Agent': ua, Accept: '*/*' }; if (req.headers.range) headers.Range = req.headers.range;
    const rq = mod.request({ host, port: port || (proto === 'https' ? 443 : 80), path, method: 'GET', headers, servername: host,
      lookup: (h, o, cb) => dohA(h).then(ips => ips.length ? (o && o.all ? cb(null, ips.map(a => ({ address: a, family: 4 }))) : cb(null, ips[0], 4)) : require('dns').lookup(h, o, cb), e => require('dns').lookup(h, o, cb)) }, up => {
      if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && left > 0) {
        up.resume(); const n = new URL(up.headers.location, proto + '://' + hostport + path);
        return go(n.protocol.replace(':', ''), n.host, n.pathname + n.search, left - 1);
      }
      const ct = String(up.headers['content-type'] || '');
      if (/mpegurl|m3u/i.test(ct) || /\.m3u8?(\?|$)/i.test(path)) {
        // liste HLS : adresses complètes réécrites pour passer elles aussi par ici
        const parts = []; up.on('data', d => parts.push(d)); up.on('end', () => {
          // toutes les adresses de la liste (absolues, « /chemin » ou relatives) rendues complètes depuis l'adresse finale du
          // serveur (après redirections), puis passées par ici
          const base = proto + '://' + hostport + path, px = v => { try { const n = new URL(v, base); return self + n.protocol.replace(':', '') + '/' + n.host + n.pathname + n.search; } catch (e) { return v; } };
          const t = Buffer.concat(parts).toString('utf8').split(/\r?\n/).map(l => { const x = l.trim(); if (!x) return l;
            if (x[0] === '#') return l.replace(/URI="([^"]+)"/g, (m0, v) => 'URI="' + px(v) + '"');
            return px(x); }).join('\n');
          res.writeHead(up.statusCode, { 'Content-Type': ct || 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*' }); res.end(t);
        }); return;
      }
      const h = { 'Access-Control-Allow-Origin': '*' }; for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (up.headers[k]) h[k] = up.headers[k];
      res.writeHead(up.statusCode, h); up.pipe(res);
      req.on('close', () => up.destroy());
    });
    rq.on('error', e => { if (!res.headersSent) { res.statusCode = 502; res.end(String(e.message)); } else res.destroy(); });
    req.on('close', () => rq.destroy());
    rq.end();
  };
  go(m[1], m[2], (m[3] || '/') + (u.search || ''), 5);
}
