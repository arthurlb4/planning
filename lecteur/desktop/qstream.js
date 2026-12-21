/* Lecture d'un torrent que qBittorrent télécharge lui-même (déjà dans sa liste : « + Films », Sonarr, Radarr…), sans le lui
   reprendre : le fichier est lu sur le disque au fur et à mesure, en attendant les morceaux pas encore arrivés (état des
   morceaux demandé à qBittorrent). qBittorrent télécharge dans l'ordre : on ne peut pas sauter plus loin que ce qui est arrivé
   (la page le limite). Utilisé par torrent.js. */
const path = require('path');
const fs = require('fs');
const RG = require('./ranger');
const VIDEO = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|flv|mpg|mpeg|ogv)$/i, VID = n => VIDEO.test(n);
const pause = ms => new Promise(r => setTimeout(r, ms));
let qbt = null;
const post = (p, o) => qbt(p, { method: 'POST', body: new URLSearchParams(o) });
const qStart = h => post('/api/v2/torrents/start', { hashes: h }).catch(() => post('/api/v2/torrents/resume', { hashes: h }));
const qPrio = (h, ids, p) => ids.length ? post('/api/v2/torrents/filePrio', { hash: h, id: ids.join('|'), priority: String(p) }) : Promise.resolve();
async function qInfo(h) { const l = await qbt('/api/v2/torrents/info?hashes=' + h); return (Array.isArray(l) && l[0]) || null; }
async function qFiles(h) { const l = await qbt('/api/v2/torrents/files?hash=' + h); return Array.isArray(l) ? l : null; }
const fIdx = (f, k) => f.index != null ? f.index : k;
const STOPPED = /^(paused|stopped)/i;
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
const BUMP = new Set(), WAIT = new Map();
async function serve(h, i, req, res) {
  let s = await qs(h, true);
  const f = fileOf(s, i); if (!s.t || !f) { res.statusCode = 404; return res.end(); }
  /* vidéo demandée : priorité NORMALE (1), surtout pas « maximale ». Dans le moteur de qBittorrent (libtorrent), les morceaux
     de priorité haute passent avant l'ordre séquentiel et sont pris au hasard (les plus rares d'abord) : en 1.64.0, tout le
     film était en priorité maximale et se téléchargeait en désordre. Seuls le premier et le dernier morceau (réglage « premiers
     et derniers morceaux en premier ») sont en priorité haute : ils arrivent d'abord, puis le reste dans l'ordre */
  if (f.progress < 1) {
    if (f.priority !== 1 && !BUMP.has(h + ':' + i)) { BUMP.add(h + ':' + i); await qPrio(h, [i], 1).catch(() => {}); }
    /* torrent dont la vidéo d'avant était FINIE (saison : épisode 1 fini et confié, épisode 2 lu ensuite) : jamais préparé à
       l'ouverture (voir torrent.js add) → pas dans l'ordre (le début arrivait, puis le reste au hasard : lecture bloquée) ou
       resté arrêté. Préparé une fois ici ; arrêté entre-temps : relancé */
    await qEnsure(h);
    if (STOPPED.test(s.t.state || '')) await qStart(h).catch(() => {});
    s.at = 0;
  }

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
/* Torrent pas fini de qBittorrent ouvert pour la lecture : dans l'ordre, début et fin d'abord (réglages vérifiés), démarré
   s'il était arrêté. Les priorités se règlent une fois le torrent chargé (sinon écrasées : « checkingResumeData ») */
const PREP = new Set();
async function qEnsure(h) { if (PREP.has(h)) return; PREP.add(h); const t = await qInfo(h).catch(() => null); if (!t) { PREP.delete(h); return; } await qPrep(h, t).catch(() => {}); }
async function qPrep(h, t) {
  PREP.add(h);
  for (let k = 0; k < 60 && t && /^(checking|moving)/i.test(t.state || ''); k++) { await pause(250); t = (await qInfo(h).catch(() => null)) || t; }
  if (!t) return;
  if (t.seq_dl === false) await post('/api/v2/torrents/toggleSequentialDownload', { hashes: h }).catch(() => {});
  if (t.f_l_piece_prio === false) await post('/api/v2/torrents/toggleFirstLastPiecePrio', { hashes: h }).catch(() => {});
  if (STOPPED.test(t.state || '')) await qStart(h).catch(() => {});
  QS.delete(h);
}
async function info(h, fi, at) {
  const s = await qs(h, true), t = s.t; if (!t) return null;
  const f = fi != null ? fileOf(s, fi) : null;
  const o = { id: h, name: t.name, files: infoFiles(s.files || []), progress: f ? f.progress : t.progress, peers: (t.num_seeds || 0) + (t.num_leechs || 0),
    known: Math.max(0, t.num_complete || 0) + Math.max(0, t.num_incomplete || 0), down: t.dlspeed || 0, up: t.upspeed || 0, warn: '', err: '', seq: true };
  if (f) {
    o.fprog = f.progress; o.fsize = f.size; o.map = pieceMap(s, fi); o.qbt = f.progress >= 1;
    o.ahead = ahead(s, fi, Math.floor(Math.max(0, Math.min(1, at || 0)) * Math.max(0, f.size - 1)));
    const w = WAIT.get(h); if (w && Date.now() - w.at < 600e3) o.wait = { p: w.pos / Math.max(1, w.size), why: w.why, s: Math.round((Date.now() - w.at) / 1000) };
  }
  return o;
}
async function prefetch(h, fi) { const s = await qs(h), f = fileOf(s, fi);
  if (f && f.progress < 1) { if (f.priority === 0) await qPrio(h, [fi], 1); await qEnsure(h); }   // dans l'ordre, démarré
  return { ok: !!f, disk: !!f && f.progress >= 1 }; }
module.exports = { init: f => { qbt = f; }, serve: (h, i, req, res) => serve(h, i, req, res).catch(() => { if (!res.headersSent) { res.statusCode = 404; res.end(); } else res.destroy(); }).finally(() => WAIT.delete(h)), info, prep: qPrep, prefetch };
