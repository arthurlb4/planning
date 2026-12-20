/* Torrents : tout passe par qBittorrent (1.64). L'appli n'a plus de moteur torrent à elle.
   Lire : le torrent est confié à qBittorrent (téléchargement dans l'ordre, début et fin du fichier d'abord) ; l'appli lit le
   fichier sur le disque au fur et à mesure, en attendant les morceaux pas encore arrivés (état des morceaux demandé à
   qBittorrent). qBittorrent garde tout : téléchargement, partage, puis rangement dans Ma médiathèque (Radarr / Sonarr).
   Pendant la lecture d'une vidéo pas finie, les autres téléchargements de qBittorrent sont mis en pause (toute la connexion
   pour le film), puis reprennent à la fin de la lecture.
   Fin de lecture : un torrent ajouté pour cette lecture et à peine commencé (moins de 5 % et 300 Mo) est retiré de
   qBittorrent avec ses fichiers ; sinon qBittorrent le finit.
     POST /torrent/add      corps : lien magnet ou adresse d'un .torrent (Prowlarr) ; ?h= empreinte si connue → { id, name, files }
     GET  /torrent/file/<id>/<i>/<nom>   la vidéo (avec Range)
     GET  /torrent/info?id=&f=&at=       avancement (sources, débit, morceaux du fichier)
     GET  /torrent/stop?id=              fin de lecture
     GET  /torrent/prefetch?id=&f=       épisode suivant demandé juste après celui en cours
     POST /torrent/qbt      { url, category } : téléchargement complet (bouton « + Films »)
   Les requêtes vers qBittorrent sont faites ici et non par la page : il refuse celles venues d'un autre site. */
const path = require('path');
const fs = require('fs');
const os = require('os');
const RG = require('./ranger');

const VIDEO = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|flv|mpg|mpeg|ogv)$/i, VID = n => VIDEO.test(n);
// Trackers publics ajoutés aux liens magnet sans tracker ; jamais à un fichier .torrent (trackers privés : passkey)
const TRACKERS = ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce', 'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce', 'udp://open.demonii.com:1337/announce', 'udp://tracker.openbittorrent.com:6969/announce',
  'https://tracker.tamersunion.org:443/announce', 'udp://explodie.org:6969/announce'];
const VPN_MSG = 'VPN inactif : connectez CyberGhost (torrents et indexeur bloqués sans VPN)';
let blocked = false;
const pause = ms => new Promise(r => setTimeout(r, ms));

/* Suivi des torrents lus depuis l'appli (liste « Téléchargés sur ce PC », fin de lecture) : .index.json
   { empreinte: { name, size, at (dernière lecture), cat, mine (ajouté pour une lecture), keep (gardé exprès) } } */
const DIR = path.join(os.tmpdir(), 'lecteur-iptv-torrents'), IDX = path.join(DIR, '.index.json'), META = path.join(DIR, '.meta');
const idxRead = () => { try { return JSON.parse(fs.readFileSync(IDX, 'utf8')) || {}; } catch (e) { return {}; } };
const idxWrite = o => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(IDX, JSON.stringify(o)); } catch (e) {} };
const idxSet = (h, o) => { const x = idxRead(); x[h] = Object.assign(x[h] || {}, o); idxWrite(x); };

/* ---------- qBittorrent (interface web locale, port 8085, réglée par l'installateur de la médiathèque) ----------
   Pas lancé : l'appli le démarre et attend son interface web ; s'il demande une connexion, elle se connecte avec le mot de
   passe gardé par l'installateur. */
const QBT = 'http://127.0.0.1:8085';
const QBT_EXE = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'qBittorrent', 'qbittorrent.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'qBittorrent', 'qbittorrent.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'qBittorrent', 'qbittorrent.exe')];
let qbtCookie = '';
async function qbtUp(base) { try { await fetch((base || QBT) + '/api/v2/app/version', { signal: AbortSignal.timeout(3000) }); return true; } catch (e) { return false; } }
async function qbtLogin(base) {
  const mdp = (() => { try { return fs.readFileSync('C:\\Mediatheque\\qbittorrent-mdp.txt', 'utf8').trim(); } catch (e) { return ''; } })();
  if (!mdp) throw new Error('qBittorrent demande une connexion : Outils › Options › Interface web, cochez « Ignorer l\'authentification pour les clients sur l\'hôte local »');
  const r = await fetch(base + '/api/v2/auth/login', { method: 'POST', body: new URLSearchParams({ username: 'admin', password: mdp }) });
  const c = (r.headers.get('set-cookie') || '').match(/SID=[^;]+/);
  if (!r.ok || !c) throw new Error('qBittorrent refuse la connexion (identifiant admin et mot de passe de C:\\Mediatheque\\qbittorrent-mdp.txt)');
  qbtCookie = c[0];
}
async function qbtEnsure(base) {
  base = base || QBT;
  if (await qbtUp(base)) return;
  const exe = QBT_EXE.find(f => { try { return fs.existsSync(f); } catch (e) { return false; } });
  if (!exe) throw new Error('qBittorrent n\'est pas installé sur ce PC (installateur de la médiathèque, ou qbittorrent.org)');
  require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  let up = false; for (let k = 0; k < 20 && !up; k++) { await pause(1000); up = await qbtUp(base); }
  const port = new URL(base).port;
  if (!up) throw new Error('qBittorrent est lancé mais son interface web ne répond pas sur le port ' + port + ' : Outils › Options › Interface web, activez-la sur le port ' + port);
}
async function qbtAt(base, p, opts) {
  opts = opts || {};
  const go = () => fetch(base + p, { method: opts.method || 'GET', body: opts.body, signal: AbortSignal.timeout(opts.timeout || 8000), headers: qbtCookie ? { Cookie: qbtCookie } : {} });
  let r = await go(); if (r.status === 403 || r.status === 401) { await qbtLogin(base); r = await go(); }
  if (opts.raw && r.ok) return Buffer.from(await r.arrayBuffer());
  const t = await r.text(); if (!r.ok) throw new Error('qBittorrent répond ' + r.status + (t ? ' ' + t.slice(0, 80) : ''));
  try { return JSON.parse(t); } catch (e) { return t; }
}
const qbt = (p, opts) => qbtAt(QBT, p, opts);
const form = o => new URLSearchParams(o);
const post = (p, o) => qbt(p, { method: 'POST', body: form(o) });
// qBittorrent 5 : start / stop ; avant : resume / pause
const qStart = h => post('/api/v2/torrents/start', { hashes: h }).catch(() => post('/api/v2/torrents/resume', { hashes: h }));
const qStop = h => post('/api/v2/torrents/stop', { hashes: h }).catch(() => post('/api/v2/torrents/pause', { hashes: h }));
const qPrio = (h, ids, p) => ids.length ? post('/api/v2/torrents/filePrio', { hash: h, id: ids.join('|'), priority: String(p) }) : Promise.resolve();
async function qInfo(h) { const l = await qbt('/api/v2/torrents/info?hashes=' + h); return (Array.isArray(l) && l[0]) || null; }
async function qFiles(h) { const l = await qbt('/api/v2/torrents/files?hash=' + h); return Array.isArray(l) ? l : null; }
const fIdx = (f, k) => f.index != null ? f.index : k;
const isDone = t => !!t && t.progress >= 1;
const STOPPED = /^(paused|stopped)/i;

// bouton « + Films » : envoi direct (lien), qBittorrent 5.1 et plus répond en JSON, avant « Ok. » ou « Fails. »
async function qbtSend(url, category, port) {
  const base = 'http://127.0.0.1:' + port;
  await qbtEnsure(base);
  const t = String(await qbtAt(base, '/api/v2/torrents/add', { method: 'POST', body: form({ urls: url, category, sequentialDownload: 'true', firstLastPiecePrio: 'true' }), timeout: 30000 })).trim();
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  const failed = j && typeof j === 'object' ? !(j.success_count > 0 || j.pending_count > 0 || (j.added_torrent_ids || []).length) && j.failure_count > 0 : /^fails/i.test(t);
  if (failed) throw new Error('torrent refusé par qBittorrent (déjà dans sa liste, ou lien invalide)');
}

/* ---------- Lien du torrent ---------- */
function btih(src) {
  const m = /xt=urn:btih:([0-9a-z]+)/i.exec(String(src)); if (!m) return '';
  let h = m[1];
  if (h.length === 32) {                                     // base 32 → hexadécimal
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
    for (const ch of h.toUpperCase()) { const v = A.indexOf(ch); if (v < 0) return ''; bits += v.toString(2).padStart(5, '0'); }
    h = bits.match(/.{4}/g).map(b => parseInt(b, 2).toString(16)).join('');
  }
  return /^[0-9a-f]{40}$/i.test(h) ? h.toLowerCase() : '';
}
function bufHash(b) { try { return require('parse-torrent')(b).infoHash || ''; } catch (e) { return ''; } }
/* Lien magnet, ou adresse d'un .torrent (suivie à la main : une redirection vers un lien magnet est reprise telle quelle) */
async function fromBody(body) {
  if (/^magnet:\?/i.test(body)) return body;
  if (!/^https?:\/\//i.test(body)) throw new Error('lien magnet ou adresse du .torrent attendu');
  let url = body;
  for (let k = 0; k < 5; k++) {
    // « localhost » essayé d'abord en IPv6 par Node alors que Prowlarr n'écoute souvent qu'en IPv4 : 127.0.0.1 en secours
    const get = u => fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    let r;
    try { r = await get(url); if (r.status >= 500) { await pause(1500); r = await get(url); } }   // indexeur en panne passagère : un nouvel essai
    catch (e) {
      if (/^https?:\/\/localhost[:/]/i.test(url)) { try { r = await get(url.replace(/^(https?:\/\/)localhost/i, '$1127.0.0.1')); } catch (e2) { e = e2; } }
      if (!r) { const c = e && e.cause && (e.cause.code || e.cause.message) || (e && e.name === 'TimeoutError' ? 'délai dépassé' : ''); throw new Error('lien du torrent injoignable' + (c ? ' (' + c + ')' : '') + ' : ' + new URL(url).host + ' · Prowlarr démarré ? indexeur en ligne ?'); }
    }
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) { if (/^magnet:\?/i.test(loc)) return loc; url = new URL(loc, url).href; continue; }
    if (!r.ok) throw new Error('le lien du torrent répond ' + r.status);
    const b = Buffer.from(await r.arrayBuffer());
    if (/^magnet:\?/i.test(b.toString('utf8', 0, 8))) return b.toString().trim();
    return b;
  }
  throw new Error('trop de redirections');
}
async function qAdd(src, h, cat, stopped) {
  await qbtEnsure();
  const fd = new FormData();
  if (Buffer.isBuffer(src)) fd.append('torrents', new Blob([src], { type: 'application/x-bittorrent' }), h + '.torrent');
  else fd.append('urls', /[?&]tr=/i.test(src) ? src : src + TRACKERS.map(x => '&tr=' + encodeURIComponent(x)).join(''));
  fd.append('category', cat || ''); fd.append('tags', 'lecteur');
  fd.append('autoTMM', 'false'); fd.append('contentLayout', 'Original'); fd.append('useDownloadPath', 'false');
  fd.append('sequentialDownload', 'true'); fd.append('firstLastPiecePrio', 'true');   // dans l'ordre de lecture, début et fin d'abord (index des MKV)
  // .torrent : arrêté le temps de choisir les fichiers ; lien magnet : il doit tourner pour recevoir sa description
  if (stopped) { fd.append('stopped', 'true'); fd.append('paused', 'true'); }
  const r = String(await qbt('/api/v2/torrents/add', { method: 'POST', body: fd, timeout: 30000 })).trim();
  if (/^fails/i.test(r) && !(await qInfo(h).catch(() => null))) throw new Error('torrent refusé par qBittorrent');
}
// description du torrent (liste des fichiers) : tout de suite pour un .torrent, quelques secondes pour un lien magnet
async function waitFiles(h, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const l = await qFiles(h).catch(() => null); if (l && l.length) return l; await pause(400); }
  throw new Error('aucune source n\'a donné la description du torrent en ' + Math.round(ms / 1000) + ' s (torrent sans source en ligne ?)');
}

/* ---------- État d'un torrent, gardé quelques instants (lecture : demandé très souvent) ---------- */
const QS = new Map();
async function qs(h, pieces) {
  let s = QS.get(h); if (!s) QS.set(h, s = { h, at: 0, pAt: 0 });
  if (Date.now() - s.at > 1000) {
    if (!s.busy) s.busy = (async () => {
      const [t, files] = await Promise.all([qInfo(h), qFiles(h)]);
      s.t = t; if (files) s.files = files;
      if (t && !s.psz) { const p = await qbt('/api/v2/torrents/properties?hash=' + h).catch(() => null); if (p && p.piece_size > 0) s.psz = p.piece_size; }
      /* début de chaque fichier dans le torrent : somme des tailles des fichiers d'avant ; mais les torrents récents (v2,
         hybrides) glissent des fichiers de remplissage invisibles (pas listés par qBittorrent) et chaque fichier commence
         alors sur un nouveau morceau : son premier morceau (piece_range) fait foi */
      if (s.files) { let o = 0; s.off = []; s.files.forEach((f, k) => { const pr = f.piece_range;
        s.off[fIdx(f, k)] = s.psz && Array.isArray(pr) && Math.floor(o / s.psz) !== pr[0] ? pr[0] * s.psz : o; o += f.size; }); }
      s.at = Date.now();
    })().finally(() => { s.busy = null; });
    await s.busy;
  }
  if (pieces && s.t && Date.now() - s.pAt > 500) {
    if (!s.pbusy) s.pbusy = (async () => { const ps = await qbt('/api/v2/torrents/pieceStates?hash=' + h).catch(() => null); if (Array.isArray(ps)) s.ps = ps; s.pAt = Date.now(); })().finally(() => { s.pbusy = null; });
    await s.pbusy;
  }
  return s;
}
const fileOf = (s, i) => (s.files || []).find((f, k) => fIdx(f, k) === i) || null;
// morceaux qui couvrent les octets a à b du fichier i
function pieceSpan(s, i, a, b) { const o = s.off[i] || 0; return [Math.floor((o + a) / s.psz), Math.floor((o + b) / s.psz)]; }
function ready(s, i, a, b) {
  const f = fileOf(s, i); if (!f) return false;
  if (f.progress >= 1) return true;
  if (!s.ps || !s.psz) return false;
  const [p0, p1] = pieceSpan(s, i, a, b);
  for (let p = p0; p <= p1; p++) if (s.ps[p] !== 2) return false;
  return true;
}
// octets prêts d'affilée à partir de pos (barre d'attente de la page), au plus 400 Mo
function ahead(s, i, pos) {
  const f = fileOf(s, i); if (!f) return 0; if (f.progress >= 1) return f.size;
  if (!s.ps || !s.psz) return 0;
  const [p0] = pieceSpan(s, i, pos, pos), [, pl] = pieceSpan(s, i, 0, Math.max(0, f.size - 1)), cap = p0 + Math.ceil(400e6 / s.psz);
  let p = p0; while (p <= pl && p < cap && s.ps[p] === 2) p++;
  return p > pl ? f.size : Math.max(0, (p - p0) * s.psz - ((s.off[i] + pos) % s.psz));
}
// fresque du fichier (comme la barre des morceaux de qBittorrent) : part reçue de chaque tranche, de 0 à 9, 200 tranches
function pieceMap(s, i) {
  const f = fileOf(s, i); if (!f || !f.size) return '';
  if (f.progress >= 1) return '9'.repeat(200);
  if (!s.ps || !s.psz) return '';
  const [a, b] = pieceSpan(s, i, 0, f.size - 1), n = b - a + 1, W = Math.min(200, n); let m = '';
  for (let k = 0; k < W; k++) { const p0 = a + Math.floor(k * n / W), p1 = Math.max(a + Math.floor((k + 1) * n / W), p0 + 1); let got = 0; for (let p = p0; p < p1; p++) if (s.ps[p] === 2) got++; m += Math.round(9 * got / (p1 - p0)); }
  return m;
}
// emplacement du fichier sur le disque (dossier de téléchargement, ou temporaire ; extension .!qB tant qu'il n'est pas fini)
function filePath(s, i) {
  const f = fileOf(s, i), t = s.t; if (!f || !t) return null;
  for (const b of [t.download_path, t.save_path].filter(Boolean)) for (const n of [f.name, f.name + '.!qB']) { const p = path.join(b, n); try { if (fs.existsSync(p)) return p; } catch (e) {} }
  if (s.files.length === 1 && t.content_path) for (const p of [t.content_path, t.content_path + '.!qB']) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return null;
}
const infoFiles = files => files.map((f, k) => ({ i: fIdx(f, k), name: path.basename(f.name), size: f.size, video: VID(f.name) }));

/* ---------- Pendant la lecture : les autres téléchargements en pause (étiquette « lecteur-pause »), repris ensuite ---------- */
const DL = /^(downloading|stalledDL|metaDL|forcedDL|queuedDL|forcedMetaDL)$/;
async function pauseOthers(h) {
  const l = await qbt('/api/v2/torrents/info?filter=downloading').catch(() => null);
  const hs = (Array.isArray(l) ? l : []).filter(t => t.hash !== h && DL.test(t.state || '')).map(t => t.hash);
  if (!hs.length) return;
  await post('/api/v2/torrents/addTags', { hashes: hs.join('|'), tags: 'lecteur-pause' }).catch(() => {});
  await qStop(hs.join('|')).catch(() => {});
}
async function resumeOthers(except) {
  const l = await qbt('/api/v2/torrents/info?tag=lecteur-pause').catch(() => null);
  const hs = (Array.isArray(l) ? l : []).map(t => t.hash).filter(x => x !== except);
  if (!hs.length) return;
  await qStart(hs.join('|')).catch(() => {});
  await post('/api/v2/torrents/removeTags', { hashes: hs.join('|'), tags: 'lecteur-pause' }).catch(() => {});
}

/* ---------- Lire ---------- */
const PLAY = new Set();          // torrents en lecture dans cette session (fin de lecture à la fermeture de l'appli)
async function add(body, h, cat, hint) {
  const t0 = Date.now();
  let t = h ? await qInfo(h).catch(() => null) : null, src = null;
  if (!t) {
    if (blocked) throw new Error(VPN_MSG);
    src = await fromBody(body);
    h = typeof src === 'string' ? btih(src) : bufHash(src);
    if (!h) throw new Error('torrent illisible');
    t = await qInfo(h).catch(() => null);
  }
  const t1 = Date.now(), fresh = !t;
  if (fresh) await qAdd(src, h, cat, Buffer.isBuffer(src));
  let files = await waitFiles(h, 90e3);
  t = await qInfo(h); if (!t) throw new Error('torrent retiré de qBittorrent');
  if (blocked && !isDone(t)) throw new Error(VPN_MSG);
  /* qBittorrent encore en train de charger le torrent (« checkingResumeData », juste après l'ajout) : les priorités réglées
     pendant ce temps étaient écrasées à la fin du chargement — la fin du fichier (index du MKV) n'était plus prioritaire et le
     lecteur l'attendait (Gourou, 1.64.4). On attend qu'il ait fini, 15 s au plus */
  for (let k = 0; k < 60 && /^(checking|moving)/i.test(t.state || ''); k++) { await pause(250); t = (await qInfo(h).catch(() => null)) || t; }
  if (fresh) {
    /* ajouté pour la lecture : rien d'autre que la vidéo regardée n'est téléchargé (bonus, autres épisodes). Film : la plus
       grosse vidéo tout de suite ; saison : l'épisode choisi par la page, à sa première demande (voir serve) */
    const vids = files.map((f, k) => [fIdx(f, k), f]).filter(([, f]) => VID(f.name));
    const main = cat === 'series' ? null : vids.sort((a, b) => b[1].size - a[1].size)[0];
    const off = files.map((f, k) => fIdx(f, k)).filter(i => !main || i !== main[0]);
    await qPrio(h, off, 0).catch(() => {});
    if (main) await qPrio(h, [main[0]], 1).catch(() => {});
    idxSet(h, { mine: 1 });
  }
  if (!isDone(t)) {
    // dans l'ordre, début et fin d'abord (torrent déjà dans qBittorrent sans ces réglages)
    // bascule (l'API n'a que ça) : seulement si qBittorrent dit clairement « non », sinon on risquait de l'éteindre
    if (t.seq_dl === false) await post('/api/v2/torrents/toggleSequentialDownload', { hashes: h }).catch(() => {});
    if (t.f_l_piece_prio === false) await post('/api/v2/torrents/toggleFirstLastPiecePrio', { hashes: h }).catch(() => {});
    await pauseOthers(h);
  }
  if (STOPPED.test(t.state || '') || fresh) await qStart(h).catch(() => {});
  /* « premiers et derniers morceaux » réappliqué (désactivé puis réactivé) une fois le torrent démarré : qBittorrent recalcule
     alors la priorité maximale du premier et du dernier pour cent du fichier, quoi qu'il soit arrivé avant */
  if (!isDone(t)) { await post('/api/v2/torrents/toggleFirstLastPiecePrio', { hashes: h }).catch(() => {}); await post('/api/v2/torrents/toggleFirstLastPiecePrio', { hashes: h }).catch(() => {});
    const t2 = await qInfo(h).catch(() => null); if (t2 && t2.f_l_piece_prio === false) await post('/api/v2/torrents/toggleFirstLastPiecePrio', { hashes: h }).catch(() => {}); }
  await post('/api/v2/torrents/removeTags', { hashes: h, tags: 'lecteur-pause' }).catch(() => {});
  if (hint && cat) RG.hintSave(h, hint);
  idxSet(h, { name: t.name, size: t.size || 0, at: Date.now(), cat: cat || t.category || '' });
  PLAY.add(h); QS.delete(h);
  RG.log('lecture ' + t.name + ' : ' + (fresh ? 'ajouté' : 'déjà dans qBittorrent') + ', état ' + t.state + ', ' + Math.round((t.progress || 0) * 100) + ' %, ordre ' + t.seq_dl + ', début/fin ' + t.f_l_piece_prio);
  files = (await qFiles(h).catch(() => null)) || files;
  return { id: h, name: t.name, files: infoFiles(files), qbt: isDone(t), ms: { torrent: t1 - t0, ready: Date.now() - t1 } };
}
const BUMP = new Set(), WAIT = new Map();
async function serve(h, i, req, res) {
  let s = await qs(h, true);
  const f = fileOf(s, i); if (!s.t || !f) { res.statusCode = 404; return res.end(); }
  /* vidéo demandée : priorité NORMALE (1), surtout pas « maximale ». Dans le moteur de qBittorrent (libtorrent), les morceaux
     de priorité haute passent avant l'ordre séquentiel et sont pris au hasard (les plus rares d'abord) : en 1.64.0, tout le
     film était en priorité maximale et se téléchargeait en désordre. Seuls le premier et le dernier morceau (réglage « premiers
     et derniers morceaux en premier ») sont en priorité haute : ils arrivent d'abord, puis le reste dans l'ordre */
  if (f.progress < 1 && f.priority !== 1 && !BUMP.has(h + ':' + i)) { BUMP.add(h + ':' + i); await qPrio(h, [i], 1).catch(() => {}); if (STOPPED.test(s.t.state || '')) await qStart(h).catch(() => {}); s.at = 0; }
  idxSet(h, { at: Date.now() }); PLAY.add(h);
  const size = f.size, m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (m) { if (m[1]) start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); if (!m[1] && m[2]) { start = Math.max(0, size - +m[2]); end = size - 1; } }
  if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
  const type = /\.(mp4|m4v)$/i.test(f.name) ? 'video/mp4' : /\.webm$/i.test(f.name) ? 'video/webm' : 'video/x-matroska';
  res.writeHead(m ? 206 : 200, Object.assign({ 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': type, 'Cache-Control': 'no-store' },
    m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}));
  if (req.method === 'HEAD') return res.end();
  let closed = false; res.on('close', () => { closed = true; });
  /* Lecture par tranches de 2 Mo : chaque tranche attend que ses morceaux soient arrivés, puis est lue sur le disque. Fichier
     rouvert à chaque tranche : jamais gardé ouvert (qBittorrent peut le renommer ou le déplacer à la fin) */
  const CH = 2 << 20;
  let pos = start, w0 = 0, wLog = -1;
  // attente de plus de 8 s au même endroit : notée dans le journal (diagnostic : quel octet, quel morceau, fichier trouvé ou non)
  const waitLog = why => { if (!w0) w0 = Date.now(); WAIT.set(h, { pos, size, why, at: w0 }); if (Date.now() - w0 > 8000 && wLog !== pos) { wLog = pos; const [p0] = s.psz ? pieceSpan(s, i, pos, pos) : [-1];
    RG.log('attente ' + (s.t && s.t.name) + ' : octet ' + pos + ' / ' + size + ' (' + (100 * pos / size).toFixed(1) + ' %), morceau ' + p0 + ' état ' + (s.ps ? s.ps[p0] : '?') + ', ' + why + ', qBittorrent ' + (s.t && s.t.state) + ' ' + Math.round(((s.t && s.t.progress) || 0) * 1000) / 10 + ' %'); } };
  while (pos <= end && !closed) {
    const len = Math.min(CH, end - pos + 1);
    try { s = await qs(h, true); } catch (e) { await pause(1000); continue; }
    if (!s.t) break;                                         // retiré de qBittorrent
    if (!ready(s, i, pos, pos + len - 1)) { waitLog('morceau pas arrivé'); await pause(300); continue; }
    const p = filePath(s, i); if (!p) { waitLog('fichier introuvable sur le disque (' + [s.t.download_path, s.t.save_path].filter(Boolean).join(' | ') + ' + ' + f.name + ')'); s.at = 0; await pause(500); continue; }
    w0 = 0; WAIT.delete(h);
    let n = 0; const buf = Buffer.allocUnsafe(len);
    try { const fd = await fs.promises.open(p, 'r'); try { n = (await fd.read(buf, 0, len, pos)).bytesRead; } finally { await fd.close(); } }
    catch (e) { s.at = 0; await pause(500); continue; }
    if (!n) { await pause(300); continue; }
    if (closed) break;
    if (!res.write(buf.subarray(0, n))) await new Promise(r => { res.once('drain', r); res.once('close', r); });
    pos += n;
  }
  if (!closed) res.end();
}
// fin de lecture : à peine commencé et ajouté pour cette lecture → retiré avec ses fichiers ; sinon qBittorrent le finit
async function release(h) {
  PLAY.delete(h); BUMP.forEach(k => { if (k.startsWith(h + ':')) BUMP.delete(k); });
  const e = idxRead()[h] || {}, t = await qInfo(h).catch(() => null);
  if (t && e.mine && !e.keep) {
    const files = (await qFiles(h).catch(() => null)) || [];
    const worth = files.some(f => VID(f.name) && f.priority > 0 && f.progress >= 0.05) || (t.downloaded || 0) > 300e6;
    if (!worth) { await post('/api/v2/torrents/delete', { hashes: h, deleteFiles: 'true' }).catch(() => {}); const o = idxRead(); delete o[h]; idxWrite(o); QS.delete(h); }
  }
  if (!PLAY.size) await resumeOthers();
}

/* ---------- Ancienne version (moteur intégré, jusqu'à 1.63) : torrents gardés par l'appli confiés à qBittorrent ----------
   Une fois au lancement : film ou épisode commencé (5 % et plus) → qBittorrent, qui reprend ce qui est déjà là ; le reste
   (simples aperçus) est supprimé. */
function keptFiles(e, buf) {
  if (!e.bf || !e.np) return null;
  let tor; try { tor = require('parse-torrent')(buf); } catch (er) { return null; }
  if (!tor || !tor.files || tor.pieces.length !== e.np) return null;
  const bf = Buffer.from(e.bf, 'base64'), has = i => !!(bf[i >> 3] & (128 >> (i & 7))), L = tor.pieceLength;
  return tor.files.map((f, i) => {
    if (!f.length) return { i, name: f.name, p: 1 };
    const a = Math.floor(f.offset / L), b = Math.floor((f.offset + f.length - 1) / L); let n = 0;
    for (let k = a; k <= b; k++) if (has(k)) n++;
    return { i, name: f.name, p: n / (b - a + 1) };
  });
}
async function migrate() {
  const o = idxRead(), old = Object.entries(o).filter(([, e]) => !e.qbt && (e.bf || e.give || e.dir));
  if (!old.length) return;
  if (!(await qbtUp())) return;
  for (const [h, e] of old) {
    let buf = null; try { buf = fs.readFileSync(path.join(META, h + '.torrent')); } catch (er) {}
    const there = e.name && fs.existsSync(path.join(e.dir || DIR, e.name));
    const k = buf && there ? keptFiles(e, buf) : null;
    const w = e.give && e.w && e.w.length ? e.w : (k || []).filter(f => VID(f.name) && f.p >= 0.05).map(f => f.i);
    if (buf && there && w.length && !(await qInfo(h).catch(() => null))) {
      try {
        const fd = new FormData();
        fd.append('torrents', new Blob([buf], { type: 'application/x-bittorrent' }), h + '.torrent');
        fd.append('savepath', e.dir || DIR); fd.append('category', e.cat || ''); fd.append('tags', 'lecteur');
        fd.append('autoTMM', 'false'); fd.append('contentLayout', 'Original'); fd.append('useDownloadPath', 'false');
        fd.append('stopped', 'true'); fd.append('paused', 'true');
        await qbt('/api/v2/torrents/add', { method: 'POST', body: fd, timeout: 30000 });
        const files = await waitFiles(h, 15e3);
        await qPrio(h, files.map((f, x) => fIdx(f, x)).filter(i => !w.includes(i)), 0).catch(() => {});
        await qStart(h).catch(() => {});
        o[h] = { name: e.name, size: e.size || 0, at: e.at || Date.now(), cat: e.cat || '' };
        continue;
      } catch (er) {}
    }
    if (e.name && !e.dir && !/[\\/]|^\.\.?$/.test(e.name)) try { fs.rmSync(path.join(DIR, e.name), { recursive: true, force: true }); } catch (er) {}
    delete o[h];
  }
  idxWrite(o);
}

/* ---------- Tâches de fond ---------- */
/* Rangement dans Ma médiathèque (ranger.js) : au lancement puis toutes les 10 min ; et qBittorrent réglé pour l'appeler à la
   fin de chaque téléchargement, appli fermée (appli native : node.exe fourni avec elle) */
const rangeTick = () => qbtUp().then(up => up && RG.rangeAll().catch(e => RG.log('erreur ' + e.message)));
setTimeout(() => {
  qbtUp().then(up => up && resumeOthers()).catch(() => {});        // pauses laissées par une lecture (appli fermée ou plantée)
  migrate().catch(() => {}).finally(() => qbtFixTrackers().catch(() => {}));
}, 15e3);
setTimeout(() => {
  rangeTick();
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) qbtUp().then(up => up && RG.autorunSetup(process.execPath, path.join(__dirname, 'ranger.js')).then(r => RG.log('qBittorrent, fin de téléchargement : ' + r)).catch(() => {}));
}, 60e3);
setInterval(rangeTick, 10 * 60e3);
/* qBittorrent coupé du réseau (pastille rouge) alors que le VPN est actif : il est resté accroché à l'ancienne carte du VPN,
   recréée à chaque connexion. Vu deux fois de suite : redémarré (5 min au moins entre deux), sans toucher à son réglage de
   carte réseau (jamais de téléchargement sans VPN) */
const QW = { off: 0, at: 0 };
async function qbtWatch() {
  if (blocked || !(await qbtUp())) { QW.off = 0; return; }
  const i = await qbt('/api/v2/transfer/info').catch(() => null);
  if (!i || i.connection_status !== 'disconnected') { QW.off = 0; return; }
  if (++QW.off < 2 || Date.now() - QW.at < 5 * 60e3) return;
  QW.off = 0; QW.at = Date.now(); RG.log('qBittorrent coupé du réseau : redémarré');
  await qbt('/api/v2/app/shutdown', { method: 'POST', body: form({}) }).catch(() => {});
  for (let k = 0; k < 30 && await qbtUp(); k++) await pause(1000);
  await qbtEnsure().catch(e => RG.log('qBittorrent pas relancé : ' + e.message));
}
setInterval(() => { qbtWatch().catch(() => {}); }, 60e3);
/* Torrents confiés autrefois avec les trackers publics en trop : retirés (s'il reste le tracker du torrent), puis annonce
   immédiate au bon tracker. Une fois au lancement. */
async function qbtFixTrackers() {
  if (!(await qbtUp())) return;
  const l = await qbt('/api/v2/torrents/info?tag=lecteur').catch(() => null);
  for (const t of Array.isArray(l) ? l : []) {
    const tr = await qbt('/api/v2/torrents/trackers?hash=' + t.hash).catch(() => null); if (!Array.isArray(tr)) continue;
    const urls = tr.map(x => x.url).filter(x => /^(https?|udp):/i.test(x)), pub = urls.filter(x => TRACKERS.includes(x));
    if (!pub.length || pub.length === urls.length) continue;
    await post('/api/v2/torrents/removeTrackers', { hash: t.hash, urls: pub.join('|') }).catch(() => {});
    await post('/api/v2/torrents/reannounce', { hashes: t.hash }).catch(() => {});
  }
}
// fermeture de l'appli : fin de lecture pour les torrents encore lus, autres téléchargements repris
async function finish() { for (const h of [...PLAY]) await release(h).catch(() => {}); await resumeOthers().catch(() => {}); }

// fichier d'un épisode : S01E05 / 1x05 dans son nom
const epRe = e => [new RegExp('S0*' + e.s + '[ ._-]?E0*' + e.n + '(?!\\d)', 'i'), new RegExp('(^|\\D)' + e.s + 'x0*' + e.n + '(?!\\d)', 'i')];
let QL = { at: 0, l: null };
async function qbtList() { if (QL.l && Date.now() - QL.at < 15000) return QL.l; const l = await qbt('/api/v2/torrents/info').catch(() => null); QL = { at: Date.now(), l }; return l; }
const readBody = req => new Promise(r => { const parts = []; req.on('data', b => parts.push(b)); req.on('end', () => r(Buffer.concat(parts).toString())); });

// Renvoie true si la requête concernait les torrents
module.exports = function handleTorrent(req, res, u) {
  if (!u.pathname.startsWith('/torrent/')) return false;
  const json = (o, code) => { if (res.headersSent) return; res.writeHead(code || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const run = (fn, code) => { Promise.resolve().then(fn).catch(e => json({ error: (e && e.message) || String(e) }, code || 500)); return true; };
  const H = k => { const h = String(u.searchParams.get(k) || '').toLowerCase(); return /^[0-9a-f]{40}$/.test(h) ? h : ''; };
  const P = u.pathname;
  // blocage sans VPN (décidé par la page) : aucun nouveau torrent ; seul un torrent déjà fini se lit
  if (P === '/torrent/guard') { blocked = u.searchParams.get('block') === '1'; json({ ok: true, blocked }); return true; }
  if (blocked && P === '/torrent/qbt') { json({ error: VPN_MSG }, 403); return true; }
  if (P === '/torrent/ping') { json({ ok: true }); return true; }   // réveil du module (surveillance, rangement)

  if (P === '/torrent/qbt' && req.method === 'POST') return run(async () => {
    let o; try { o = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json({ error: 'demande illisible' }, 400); }
    if (!/^(magnet:\?|https?:\/\/)/i.test(o.url || '')) return json({ error: 'lien attendu' }, 400);
    await qbtSend(o.url, String(o.category || ''), +o.port || 8085); json({ ok: true });
  }, 502);

  if (P === '/torrent/add' && req.method === 'POST') return run(async () => {
    const body = (await readBody(req)).trim(), cat = u.searchParams.get('cat') || '';
    const hint = { kind: cat === 'series' ? 'series' : 'movie', tmdb: +u.searchParams.get('tmdb') || 0, title: u.searchParams.get('title') || '', orig: u.searchParams.get('orig') || '', year: +u.searchParams.get('year') || 0 };
    json(await add(body, H('h'), cat, hint));
  }, 504);

  const m = /^\/torrent\/file\/([0-9a-f]{40})\/(\d+)\//i.exec(P);
  if (m) { serve(m[1].toLowerCase(), +m[2], req, res).catch(() => { if (!res.headersSent) { res.statusCode = 404; res.end(); } else res.destroy(); }).finally(() => WAIT.delete(m[1].toLowerCase())); return true; }

  if (P === '/torrent/info') return run(async () => {
    const h = H('id'); if (!h) return json({ error: 'id' }, 400);
    const s = await qs(h, true), t = s.t; if (!t) return json({ error: 'torrent fermé' }, 404);
    const fi = u.searchParams.get('f'), f = fi != null ? fileOf(s, +fi) : null;
    const o = { id: h, name: t.name, files: infoFiles(s.files || []), progress: f ? f.progress : t.progress, peers: (t.num_seeds || 0) + (t.num_leechs || 0),
      known: Math.max(0, t.num_complete || 0) + Math.max(0, t.num_incomplete || 0), down: t.dlspeed || 0, up: t.upspeed || 0, warn: '', err: '' };
    if (f) {
      o.fprog = f.progress; o.fsize = f.size; o.map = pieceMap(s, +fi); o.qbt = f.progress >= 1;
      // lecture qui attend un passage pas encore arrivé : où (part du fichier) et depuis combien de temps
      const w = WAIT.get(h); if (w && Date.now() - w.at < 600e3) o.wait = { p: w.pos / Math.max(1, w.size), why: w.why, s: Math.round((Date.now() - w.at) / 1000) };
      const at = Math.max(0, Math.min(1, +u.searchParams.get('at') || 0)); o.ahead = ahead(s, +fi, Math.floor(at * Math.max(0, f.size - 1)));
    }
    // aucune source : message du tracker (refus, torrent inconnu…)
    if (!o.peers && !o.qbt) { const tr = await qbt('/api/v2/torrents/trackers?hash=' + h).catch(() => null); const x = (Array.isArray(tr) ? tr : []).find(r => /^(https?|udp):/i.test(r.url) && r.msg); if (x) o.warn = String(x.msg).slice(0, 200); }
    json(o);
  });

  if (P === '/torrent/stop') { const h = H('id'); if (h) release(h).catch(() => {}); json({ ok: true }); return true; }

  if (P === '/torrent/prefetch') return run(async () => {
    const h = H('id'), fi = +u.searchParams.get('f'); if (!h) return json({ ok: false });
    const s = await qs(h), f = fileOf(s, fi); if (!f) return json({ ok: false });
    if (f.progress < 1 && f.priority === 0) await qPrio(h, [fi], 1);   // téléchargé à la suite (même priorité normale, dans l'ordre)
    json({ ok: true, disk: f.progress >= 1 });
  });

  /* Supprimer un torrent et ses fichiers (corbeille de la page) : retiré de qBittorrent avec ses fichiers, oublié de l'index.
     Seulement depuis la page du lecteur. */
  if (P === '/torrent/delete' && req.method === 'POST') {
    const o0 = String(req.headers.origin || '');
    if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { json({ error: 'refusé' }, 403); return true; }
    return run(async () => {
      const h = H('id'); if (!h) return json({ error: 'id' }, 400);
      if (await qbtUp()) await post('/api/v2/torrents/delete', { hashes: h, deleteFiles: 'true' }).catch(() => {});
      const o = idxRead(); delete o[h]; idxWrite(o); QS.delete(h); QL.at = 0; PLAY.delete(h);
      json({ ok: true });
    });
  }

  // torrents lus depuis l'appli : nom, taille, part reçue, dernière lecture (ceux retirés de qBittorrent sont oubliés)
  if (P === '/torrent/list') return run(async () => {
    const o = idxRead(), hs = Object.keys(o), qp = {};
    if (hs.length && await qbtUp()) {
      const l = await qbt('/api/v2/torrents/info?hashes=' + hs.join('|')).catch(() => null);
      if (Array.isArray(l)) { l.forEach(x => { qp[x.hash] = x.state === 'missingFiles' ? -1 : x.progress; }); const gone = hs.filter(h => qp[h] == null || qp[h] === -1); if (gone.length) { gone.forEach(h => delete o[h]); idxWrite(o); } }
    }
    json(Object.entries(o).map(([id, e]) => ({ id, name: e.name, size: e.size || 0, at: e.at || 0, pct: qp[id] > 0 ? qp[id] : 0, qbt: true })).sort((a, b) => b.at - a.at));
  });

  /* Télécharger un épisode (ep = { s, n }) ou tout le torrent pour le garder, sans le regarder : déjà dans qBittorrent → ses
     fichiers repassent en « télécharger » ; sinon → confié à qBittorrent avec seulement ces fichiers. Corps { src, h, ep, cat }. */
  if (P === '/torrent/keep' && req.method === 'POST') return run(async () => {
    const o = JSON.parse(await readBody(req) || '{}'), ep = o.ep && +o.ep.n ? { s: +o.ep.s, n: +o.ep.n } : null;
    if (blocked) throw new Error(VPN_MSG);
    const pick = files => files.map((f, k) => [fIdx(f, k), f.name]).filter(([, nm]) => VID(nm) && (!ep || epRe(ep).some(r => r.test(path.basename(nm))))).map(([i]) => i);
    const hint = o.tmdb || o.title ? { kind: o.cat === 'series' ? 'series' : 'movie', tmdb: +o.tmdb || 0, title: o.title || '', orig: o.orig || '', year: +o.year || 0 } : null;
    let h = /^[0-9a-f]{40}$/i.test(o.h || '') ? o.h.toLowerCase() : '', src = null;
    await qbtEnsure();
    let t = h ? await qInfo(h).catch(() => null) : null;
    if (!t) { src = await fromBody(String(o.src || '')); h = typeof src === 'string' ? btih(src) : bufHash(src); if (!h) throw new Error('torrent illisible'); t = await qInfo(h).catch(() => null); }
    if (t) {
      const files = (await qFiles(h)) || [], ids = pick(files);
      if (!ids.length) throw new Error('épisode introuvable dans ce torrent');
      await qPrio(h, ids, 1); await qStart(h).catch(() => {});
      if (hint) RG.hintSave(h, hint); idxSet(h, { keep: 1 }); return json({ ok: true, h, where: 'qbt' });
    }
    await qAdd(src, h, o.cat || '', Buffer.isBuffer(src));
    idxSet(h, { name: '', at: Date.now(), cat: o.cat || '', keep: 1 });
    if (hint) RG.hintSave(h, hint);
    (async () => {                                           // description reçue → seulement les vidéos voulues, puis départ
      const files = await waitFiles(h, 120e3), keep = new Set(pick(files));
      await qPrio(h, files.map((f, k) => fIdx(f, k)).filter(i => !keep.has(i)), 0).catch(() => {});
      await qStart(h).catch(() => {});
      const t2 = await qInfo(h).catch(() => null); if (t2) idxSet(h, { name: t2.name, size: t2.size || 0 });
    })().catch(() => {});
    json({ ok: true, h, where: 'qbt-new' });
  }, 502);

  // avancement de chaque fichier de ces torrents (fiche d'une série, menu Épisodes) ; q : titres de la série (« titre|titre
  // original ») pour retrouver aussi les torrents dont le nom commence par l'un d'eux (Sonarr, « + Séries »…)
  if (P === '/torrent/have') return run(async () => {
    const ids = (u.searchParams.get('ids') || '').toLowerCase().split(',').filter(h => /^[0-9a-f]{40}$/.test(h)).slice(0, 50), out = {};
    if (!(await qbtUp())) return json(out);
    const nrm = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    const qs0 = (u.searchParams.get('q') || '').split('|').map(nrm).filter(x => x.length >= 2);
    if (qs0.length) { const l = await qbtList(); (Array.isArray(l) ? l : []).forEach(t => { const n = nrm(t.name); if (t.hash && !ids.includes(t.hash) && qs0.some(q => n === q || n.startsWith(q + ' '))) ids.push(t.hash); }); }
    for (const h of ids) { const l = await qFiles(h).catch(() => null); if (l && l.length) out[h] = l.map((f, k) => ({ i: fIdx(f, k), name: path.basename(f.name), size: f.size, p: f.progress })); }
    json(out);
  });

  // état du téléchargement d'un torrent (fiche d'un film) : part reçue, vitesse, temps restant
  if (P === '/torrent/qinfo') return run(async () => {
    const h = H('h'); if (!h) return json({ error: 'h' }, 400);
    if (!(await qbtUp())) return json({ where: '' });
    const x = await qInfo(h).catch(() => null); if (!x) return json({ where: '' });
    json({ where: 'qbt', p: x.progress || 0, dl: x.dlspeed || 0, eta: x.eta >= 8640000 ? -1 : x.eta, size: x.size || 0, state: x.state || '', peers: x.num_seeds || 0 });
  });

  // films et séries arrivés récemment d'après Radarr / Sonarr (voir ranger.js), même téléchargés sans l'appli
  if (P === '/torrent/arrseries') return run(async () => json((await RG.recentSeries()) || []), 502);
  if (P === '/torrent/arrfilms') return run(async () => json((await RG.recentMovies()) || []), 502);
  // rangement tout de suite (Paramètres) : compte rendu par torrent
  if (P === '/torrent/ranger') return run(async () => json({ ok: true, r: await RG.rangeAll() }), 502);

  res.statusCode = 404; res.end(); return true;
};
module.exports.finish = finish;
