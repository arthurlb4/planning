/* ---------- Torrents (1.65) : le moteur de l'appli télécharge, qBittorrent ne fait que partager les films TERMINÉS ----------
   Lecture : le moteur de l'appli télécharge en priorité l'endroit lu (début, index en fin de fichier, endroit où l'on saute).
   Fin de lecture : un film commencé (5 % et plus) continue à se télécharger seul, en arrière-plan, même fenêtre fermée (ce
   processus reste alors ouvert jusqu'à la fin des téléchargements) ; un simple aperçu est fermé. Pendant une lecture, les
   téléchargements en arrière-plan sont en pause. Téléchargement fini : confié à qBittorrent, complet, une seule fois, pour le
   partage (et le rangement dans Ma médiathèque) ; jamais repris ensuite. Torrent déjà dans qBittorrent (« + Films », Sonarr…) :
   lu depuis le disque (fini) ou pendant que qBittorrent le télécharge (dans l'ordre), sans le lui reprendre.
   Jamais rien sans VPN : ce processus vérifie lui-même la carte réseau du VPN toutes les 4 s (même appli fermée) ; VPN coupé →
   tout en pause, connexions coupées ; rien ne reprend avant son retour. */
// Lecture de vidéos depuis un torrent fourni par l'utilisateur (lien magnet ou fichier .torrent), pour ses propres fichiers.
// Client webtorrent : rien n'est téléchargé d'avance, seuls les morceaux demandés par la lecture (dans l'ordre) arrivent ;
// la vidéo est servie en local avec gestion des plages (Range), puis lue par le convertisseur habituel (ffmpeg).
// Comme tout client torrent, les morceaux reçus sont repartagés tant que le torrent est ouvert.
//   POST /torrent/add      corps : lien magnet, fichier .torrent en base64, ou adresse http(s) d'un .torrent (lien de
//                          téléchargement de Prowlarr, qui peut aussi renvoyer vers un lien magnet) → { id, name, files }
//   GET  /torrent/info?id= avancement (progression, pairs, débit)
//   GET  /torrent/file/<id>/<i>/<nom>   la vidéo (avec Range)
//   GET  /torrent/stop?id= fermeture du torrent (fichiers gardés une semaine après la dernière lecture, 80 Go au plus)
//   GET  /torrent/prefetch?id=&f= début d'un autre fichier du torrent demandé d'avance (épisode suivant)
//   Dossier : celui de qBittorrent (même disque que la médiathèque). En fin de lecture, le torrent passe à qBittorrent, qui
//   reprend les morceaux déjà reçus, finit le téléchargement et partage (ratio) ; Radarr / Sonarr le rangent ensuite.
//   POST /torrent/qbt      { url, category } : envoi à qBittorrent (téléchargement complet, rangé ensuite par Radarr / Sonarr) ;
//                          fait ici et non par la page : qBittorrent refuse les requêtes venues d'un autre site
const path = require('path');
const RG = require('./ranger');
const os = require('os');
const fs = require('fs');

const DIR = path.join(os.tmpdir(), 'lecteur-iptv-torrents');
const VIDEO = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|flv|mpg|mpeg|ogv)$/i;
// Trackers publics ajoutés aux liens magnet (souvent sans tracker ou avec des trackers morts) : sans eux, seul le DHT
// trouve des pairs, ce qui peut prendre longtemps. Jamais ajoutés à un fichier .torrent (trackers privés : passkey).
const TRACKERS = ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce', 'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce', 'udp://open.demonii.com:1337/announce', 'udp://tracker.openbittorrent.com:6969/announce',
  'https://tracker.tamersunion.org:443/announce', 'udp://explodie.org:6969/announce'];
let client = null, clientErr = '', blocked = false;
/* VPN vérifié ici aussi (le processus continue appli fermée) : carte réseau du VPN allumée avec une adresse, comme la page.
   Réglages de la page (garde activée, nom de la carte) gardés sur le disque. Sans VPN : tout en pause, connexions coupées. */
const VPN_RE = /cyberghost|wireguard|wintun|openvpn|tap-windows|\btap\b|\btun\b|vpn|nordlynx|nordwhisper|proton|mullvad|surfshark/i;
const VGF = path.join(os.tmpdir(), 'lecteur-iptv-torrents', '.vpn.json');
const VG = (() => { try { return Object.assign({ on: true, pat: '', ifn: '' }, JSON.parse(fs.readFileSync(VGF, 'utf8'))); } catch (e) { return { on: true, pat: '' }; } })();
const vgSave = () => { try { fs.mkdirSync(path.dirname(VGF), { recursive: true }); fs.writeFileSync(VGF, JSON.stringify(VG)); } catch (e) {} };
/* ifn : nom de la carte reconnue par l'appli, qui lit aussi sa description (« CyberGhost… » sous un nom comme « Ethernet 3 ») :
   ce module ne voit que les noms, il reprend donc celui-là, à la lettre */
const vpnRe = () => { let re = VPN_RE; if (VG.ifn) { try { return new RegExp(String(VG.ifn).split(/[\n\t]/).filter(Boolean).map(n => '^' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$').concat(VPN_RE.source).join('|'), 'i'); } catch (e) {} } if (VG.pat) { try { re = new RegExp(String(VG.pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); } catch (e) {} } return re; };
function vpnUp() {
  if (!VG.on) return true;
  const re = vpnRe();
  try { return Object.entries(os.networkInterfaces()).some(([n, l]) => (l || []).some(a => !a.internal) && re.test(n)) && !ROUTE.why; } catch (e) { return false; }
}
/* Vérification stricte : la carte du VPN allumée ne suffit pas (VPN « connecté » sans tunnel, ou autre logiciel qui reprend la
   main sur les routes). Adresse que Windows choisirait pour joindre Internet (socket UDP « connectée » : aucun paquet envoyé),
   en IPv4 et en IPv6 : elle doit être celle de la carte du VPN ; une IPv6 hors VPN est une fuite. Toutes les 4 s */
const ROUTE = { why: '', dev: '' };   // dev : carte par laquelle passe le trafic vers Internet
function localFor(fam, ip) {
  return new Promise(r => { let s; try { s = require('dgram').createSocket(fam); } catch (e) { return r(''); }
    const end = v => { try { s.close(); } catch (e) {} r(v); };
    s.on('error', () => end(''));
    try { s.connect(53, ip, () => { let a = ''; try { a = s.address().address; } catch (e) {} end(a); }); } catch (e) { end(''); }
    setTimeout(() => end(''), 1500); });
}
async function routeCheck() {
  if (!VG.on) { ROUTE.why = ''; return; }
  const re = vpnRe(), mine = new Set(); let up = false;
  for (const [n, l] of Object.entries(os.networkInterfaces())) if (re.test(n)) (l || []).forEach(a => { if (!a.internal) { up = true; mine.add(String(a.address).replace(/%.*$/, '').toLowerCase()); } });
  if (!up) { ROUTE.why = ''; return; }                      // VPN coupé : déjà bloqué par ailleurs
  const v4 = (await localFor('udp4', '1.1.1.1')).toLowerCase(), v6 = (await localFor('udp6', '2606:4700:4700::1111')).replace(/%.*$/, '').toLowerCase();
  /* IPv6 hors VPN : une fuite seulement si Internet répond vraiment par là (CyberGhost bloque souvent l'IPv6 par son pare-feu
     sans retirer la route de la box : route présente, mais rien ne passe) ; essai de connexion de 3 s */
  let v6leak = false;
  if (v6 && !/^fe80:/.test(v6) && !mine.has(v6)) v6leak = await new Promise(r => { const sk = require('net').connect({ host: '2606:4700:4700::1111', port: 443, family: 6, timeout: 3000 });
    const end = v => { try { sk.destroy(); } catch (e) {} r(v); }; sk.on('connect', () => end(true)); sk.on('timeout', () => end(false)); sk.on('error', () => end(false)); });
  // carte par laquelle passe vraiment le trafic (diagnostic : « Ethernet » = fuite, autre carte du VPN = à ajouter)
  const dev = v4 ? (Object.entries(os.networkInterfaces()).find(([, l]) => (l || []).some(a => String(a.address).toLowerCase() === v4)) || [''])[0] : '';
  ROUTE.dev = dev; const via = v4 && !mine.has(v4) ? dev : '';
  const why = v4 && !mine.has(v4) ? 'le trafic Internet ne passe pas par le VPN' + (via ? ' (il passe par « ' + via + ' »)' : '') : v6leak ? 'fuite IPv6 (désactivez IPv6 dans le VPN)' : '';
  if (why !== ROUTE.why) RG.log('VPN : ' + (why || 'trafic de nouveau dans le tunnel'));
  ROUTE.why = why;
}
let routeRun = false; const routeTick = () => { if (routeRun) return; routeRun = true; routeCheck().catch(() => {}).finally(() => { routeRun = false; }); };
setInterval(routeTick, 4000); setTimeout(routeTick, 500);
function setBlocked(b) {
  if (b === blocked) return; blocked = b;
  if (client && !client.destroyed) client.torrents.forEach(t => { try { if (blocked) { t.pause(); (t.wires || []).slice().forEach(w => w.destroy()); } else if (!t._held && !t._upause) t.resume(); } catch (e) {} });
  if (!blocked) setTimeout(() => bgResume().catch(() => {}), 2000);     // VPN revenu : téléchargements laissés en plan repris
  // VPN revenu : qBittorrent vérifié tout de suite (nouvelle carte du VPN) ; redémarré s'il reste coupé du réseau
  if (!blocked) [20e3, 60e3].forEach(ms => setTimeout(() => qbtWatch(true).catch(() => {}), ms));
}
setInterval(() => { const off = !vpnUp(); if (off !== blocked) setBlocked(off); }, 4000);
const VPN_MSG = 'VPN inactif : connectez le VPN (torrents et indexeur bloqués sans VPN)';
function getClient() {
  if (!client || client.destroyed) {
    const WebTorrent = require('webtorrent');
    // pas de DHT : inutile aux trackers privés, et coûteux en processeur (milliers de contacts entretenus en permanence) ;
    // les liens magnet publics gardent les trackers publics. 35 connexions par torrent suffisent largement à la lecture.
    client = new WebTorrent({ utp: false, dht: false, lsd: false, maxConns: 35 });   // pas de module natif à compiler
    client.on('error', e => { clientErr = e.message || String(e); });
    // vitesse : voir throttleTick (plafond intelligent)
    TH.cur = 0; throttleTick();
  }
  return client;
}
/* Fichiers gardés une semaine après leur dernière lecture (relire le même film repart des morceaux déjà reçus, sans
   retélécharger), puis supprimés ; au-delà de 80 Go en tout, les plus anciens partent d'abord. Suivi dans .index.json :
   { infoHash: { name, size, at } } (at : dernière ouverture ou lecture). */
const KEEP = 7 * 864e5, MAXB = 80e9, IDX = path.join(DIR, '.index.json');
const idxRead = () => { try { return JSON.parse(fs.readFileSync(IDX, 'utf8')) || {}; } catch (e) { return {}; } };
const idxWrite = o => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(IDX, JSON.stringify(o)); } catch (e) {} };
// bf : morceaux reçus (pour ne pas tout relire et recontrôler à la réouverture : ~1 min pour un film 4K) ; mt : date des fichiers
function idxTouch(t, extra) {
  if (!t || !t.infoHash || !t.name) return; const o = idxRead(), p0 = o[t.infoHash] || {}, e = Object.assign({ name: t.name, size: t.length || 0, at: Date.now(), dir: t.path || DIR, cat: t._cat || '' }, p0.give ? { give: 1, w: p0.w } : {}, p0.up ? { up: 1 } : {}, extra || {}); if (!e.up) delete e.up;   // « à rendre à qBittorrent » gardé
  if (t.ready && t.bitfield && t.bitfield.buffer) { e.bf = Buffer.from(t.bitfield.buffer).toString('base64'); e.np = t.pieces.length; e.mt = fileTimes(t); }
  o[t.infoHash] = e; idxWrite(o);
}
const fileTimes = t => t.files.map(f => { try { return Math.round(fs.statSync(path.join(t.path || DIR, f.path)).mtimeMs); } catch (e) { return 0; } }).join(',');
// réouverture d'un torrent déjà lu : morceaux reçus repris de l'index si les fichiers n'ont pas bougé, sans tout recontrôler
function fastResume(t) {
  t.once('metadata', () => {
    const e = idxRead()[t.infoHash];
    if (!e || !e.bf || e.np !== t.pieces.length || e.mt !== fileTimes(t)) return;
    const bf = Buffer.from(e.bf, 'base64');
    t._verifyPieces = cb => { for (let i = 0; i < t.pieces.length; i++) if (bf[i >> 3] & (128 >> (i % 8))) t._markVerified(i); queueMicrotask(() => cb(null)); };
  });
}
function cleanup() {
  const o = idxRead(), open = new Set(client ? client.torrents.map(t => t.infoHash) : []);
  const rm = h => { const e = o[h]; if (e && e.name && !/[\\/]|^\.\.?$/.test(e.name)) try { fs.rmSync(path.join(e.dir || DIR, e.name), { recursive: true, force: true }); } catch (er) {} try { fs.rmSync(path.join(META, h + '.torrent'), { force: true }); } catch (er) {} delete o[h]; };
  // passés à qBittorrent : à lui de les garder
  Object.keys(o).forEach(h => { if (!open.has(h) && !o[h].qbt && Date.now() - o[h].at > KEEP) rm(h); });
  let tot = Object.values(o).reduce((a, e) => a + (e.qbt ? 0 : e.size || 0), 0);
  Object.keys(o).filter(h => !open.has(h) && !o[h].qbt).sort((a, b) => o[a].at - o[b].at).forEach(h => { if (tot > MAXB) { tot -= o[h].size || 0; rm(h); } });
  // fichiers d'avant le suivi (anciennes versions) : supprimés s'ils datent de plus d'une semaine
  const known = new Set(Object.values(o).map(e => e.name));
  try { fs.readdirSync(DIR).forEach(n => { if (n === '.index.json' || n === '.meta' || known.has(n)) return; const f = path.join(DIR, n); try { if (Date.now() - fs.statSync(f).mtimeMs > KEEP) fs.rmSync(f, { recursive: true, force: true }); } catch (e) {} }); } catch (e) {}
  idxWrite(o);
}
setTimeout(() => { cleanup(); bgResume().catch(() => {}).finally(() => qbtFixTrackers().catch(() => {})); }, 20e3);
/* Rangement dans Ma médiathèque (ranger.js) : au lancement puis toutes les 10 min ; et qBittorrent réglé pour l'appeler à la
   fin de chaque téléchargement, appli fermée (appli native : node.exe fourni avec elle) */
const rangeTick = () => qbtUp(QBT).then(up => up && RG.rangeAll().catch(e => RG.log('erreur ' + e.message)));
setTimeout(() => {
  rangeTick();
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) qbtUp(QBT).then(up => up && RG.autorunSetup(process.execPath, path.join(__dirname, 'ranger.js')).then(r => RG.log('qBittorrent, fin de téléchargement : ' + r)).catch(() => {}));
}, 60e3);
setInterval(rangeTick, 10 * 60e3);
/* qBittorrent coupé du réseau (pastille rouge) alors que le VPN est actif : il est resté accroché à l'ancienne carte du VPN,
   recréée à chaque connexion (qBittorrent lancé avant le VPN, ou VPN reconnecté depuis). Vu deux fois de suite : redémarré
   (5 min au moins entre deux), sans toucher à son réglage de carte réseau (jamais de téléchargement sans VPN) */
const QW = { off: 0, at: 0 };
/* Carte réseau de qBittorrent : toujours celle du VPN, telle qu'elle existe maintenant. CyberGhost la recrée à chaque
   connexion (nouvel identifiant Windows) : qBittorrent restait relié à l'ancienne, disparue (pastille rouge, trackers
   injoignables). Réglée aussi si qBittorrent est sur « n'importe quelle interface » (téléchargement possible hors VPN).
   Jamais remise sur « n'importe quelle interface » */
async function qbtBind() {
  if (blocked || !VG.on) return;
  const [L, P] = await Promise.all([qbt('/api/v2/app/networkInterfaceList').catch(() => null), qbt('/api/v2/app/preferences').catch(() => null)]);
  if (!Array.isArray(L) || !P || typeof P !== 'object') return;
  /* la carte par laquelle passe vraiment le trafic (NordLynx), pas une autre carte de VPN allumée sans servir (TAP-Windows
     d'OpenVPN) : nom et description de chaque carte donnés par l'appli, carte du trafic vue ici */
  const lines = String(VG.ifn || '').split('\n').filter(Boolean).map(l => l.split('\t').filter(Boolean).map(n => n.toLowerCase()));
  const up = new Set([].concat(...lines)), nm = x => String(x.name || '').toLowerCase();
  const live = ROUTE.dev ? lines.find(l => l[0] === ROUTE.dev.toLowerCase()) : null;
  let vpn = live ? L.filter(x => x && x.value && live.includes(nm(x))) : [];
  if (!vpn.length && !ROUTE.dev) vpn = L.filter(x => x && x.value && up.has(nm(x))).slice(0, lines.length === 1 ? 1 : 0);   // une seule carte : sans hésitation
  if (!vpn.length) { const re = vpnRe(), r = L.filter(x => x && x.value && re.test(String(x.name || ''))); if (!up.size || r.length === 1) vpn = r; }   // plusieurs candidates sans certitude : on ne touche à rien
  if (!vpn.length) return;
  /* adresse précise choisie sous la carte (celle d'une ancienne connexion ou d'un autre VPN) : « L'adresse demandée n'est pas
     valide dans son contexte » sur tous les trackers ; remise sur « toutes les adresses » de la carte du VPN */
  const ad = String(P.current_interface_address || ''), here = new Set([].concat(...Object.values(os.networkInterfaces())).map(a => String((a && a.address) || '').replace(/%.*$/, '').toLowerCase()));
  const old = ad && !/^(0\.0\.0\.0|::)$/.test(ad) && !here.has(ad.replace(/%.*$/, '').toLowerCase()), same = vpn.some(x => x.value === P.current_network_interface);
  if (same && !old) return;
  if (same) { await qbt('/api/v2/app/setPreferences', { method: 'POST', body: form({ json: JSON.stringify({ current_interface_address: '' }) }) }); RG.log('qBittorrent : ancienne adresse du VPN retirée (' + ad + ')'); return; }
  await qbt('/api/v2/app/setPreferences', { method: 'POST', body: form({ json: JSON.stringify(Object.assign({ current_network_interface: vpn[0].value }, ad ? { current_interface_address: '' } : {})) }) });
  RG.log('qBittorrent relié à la carte du VPN : ' + vpn[0].name + (P.current_network_interface ? ' (l\'ancienne n\'existait plus)' : ' (il était sur « n\'importe quelle interface »)'));
}
async function qbtWatch(back) {
  if (blocked || !(await qbtUp(QBT))) { QW.off = 0; return; }
  await qbtBind().catch(e => RG.log('qBittorrent, carte du VPN : ' + e.message));
  const i = await qbt('/api/v2/transfer/info').catch(() => null);
  if (!i || i.connection_status !== 'disconnected') { QW.off = 0; return; }
  // juste après le retour du VPN : sans attendre une seconde vérification (1 min au moins entre deux redémarrages)
  if (back ? Date.now() - QW.at < 60e3 : ++QW.off < 2 || Date.now() - QW.at < 5 * 60e3) return;
  QW.off = 0; QW.at = Date.now(); RG.log('qBittorrent coupé du réseau' + (back ? ' au retour du VPN' : '') + ' : redémarré');
  await qbt('/api/v2/app/shutdown', { method: 'POST', body: form({}) }).catch(() => {});
  for (let k = 0; k < 30 && await qbtUp(QBT); k++) await pause(1000);
  await qbtEnsure(QBT).catch(e => RG.log('qBittorrent pas relancé : ' + e.message));
}
setInterval(() => { qbtWatch().catch(() => {}); }, 60e3); setTimeout(() => qbtWatch().catch(() => {}), 15e3); setInterval(cleanup, 6 * 3600e3);
// à la fermeture de l'appli : torrents fermés, fichiers gardés ; ceux assez avancés passent à qBittorrent au lancement suivant
process.on('exit', () => { try { if (client) client.torrents.forEach(t => idxTouch(t, t._bg || worth(t) ? { bg: 1, w: [...(t._watched || [])] } : null)); } catch (e) {} try { if (client) client.destroy(); } catch (e) {} });

// progression : celle du fichier en lecture (sinon du plus gros fichier vidéo) ; « known » = pairs trouvés par les trackers
// et le DHT, pas encore forcément connectés
const mainFile = t => t._playing != null ? t.files[t._playing] : t.files.filter(f => VIDEO.test(f.name)).sort((a, b) => b.length - a.length)[0];
const info = t => { const f = t.ready && mainFile(t);
  return { id: t.infoHash, name: t.name, files: (t.files || []).map((f, i) => ({ i, name: f.name, size: f.length, video: VIDEO.test(f.name) })),
    progress: f ? f.progress : t.progress, peers: t.numPeers, known: t._peersLength || 0, down: t.downloadSpeed, up: t.uploadSpeed,
    warn: t._lastWarn || '', err: clientErr }; };

/* Description du torrent (.torrent) gardée sur le disque dès qu'elle est connue : un torrent déjà ouvert une fois se rouvre
   tout de suite, sans redemander sa description aux pairs (plusieurs secondes, parfois plus) */
const META = path.join(DIR, '.meta');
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
function metaSave(t) { try { if (t && t.infoHash && t.torrentFile) { fs.mkdirSync(META, { recursive: true }); const f = path.join(META, t.infoHash + '.torrent'); if (!fs.existsSync(f)) fs.writeFileSync(f, t.torrentFile); } } catch (e) {} }
function metaLoad(src) { try { const h = typeof src === 'string' ? btih(src) : ''; const f = h && path.join(META, h + '.torrent'); return f && fs.existsSync(f) ? cleanTorrent(fs.readFileSync(f)) : null; } catch (e) { return null; } }
/* Torrent privé (ou qui a ses propres trackers) : trackers publics ajoutés autrefois par l'appli retirés (même empreinte :
   seule la liste des trackers change) */
function cleanTorrent(buf) {
  try {
    const pt = require('parse-torrent'), t = pt(buf), mine = (t.announce || []).filter(a => !TRACKERS.includes(a));
    if (!mine.length || mine.length === (t.announce || []).length) return buf;
    t.announce = mine; return pt.toTorrentFile(t);
  } catch (e) { return buf; }
}
async function add(src, cat) {
  const h = typeof src === 'string' ? btih(src) : bufHash(src), c = getClient();
  let dir = null;
  if (h && !c.get(h)) {
    const q = await qbtHas(h).catch(() => null);
    // déjà dans qBittorrent : laissé chez lui (il continue de partager). Chaque vidéo déjà finie est lue depuis le disque, tout
    // de suite ; pas finie : lue pendant que qBittorrent la télécharge (qstream.js), jamais reprise par l'appli
    if (q) { q.cat = cat || q.t.category || ''; QB.set(h, q); if (!q.done) { await QSTR.prep(h, q.t); q.info.seq = true; q.info.qbt = false; } return q.info; }
    cat = cat || (q && q.t.category) || '';
  }
  if (!dir) dir = await dlDir();
  return addWt(src, cat, dir);
}
/* Moins de calcul pour le processeur : webtorrent recalcule ses demandes auprès de toutes les sources à chaque annonce d'un
   pair (« j'ai reçu tel morceau ») ou bloc reçu, des centaines de fois par seconde sur un film récent très partagé, en
   parcourant des milliers de morceaux : node.exe tournait à fond. Recalculs regroupés : au plus un toutes les 40 ms. */
function calm(t) {
  if (!t || t._calm || typeof t._update !== 'function') return;
  const run = t._update.bind(t); let wait = null; t._calm = true;
  t._update = () => { if (wait) return; wait = setTimeout(() => { wait = null; if (!t.destroyed) run(); }, 40); };
}
function addWt(src, cat, dir) {
  return new Promise((resolve, reject) => {
    const c = getClient(), old = c.get(src);
    const saved = !old ? metaLoad(src) : null; if (saved) { const t0 = c.get(btih(src)); if (t0 && t0.ready) return resolve(info(t0)); }
    if (old && old.ready) return resolve(info(old));
    let done = false;
    const timer = setTimeout(() => { if (done) return; done = true; try { const t = c.get(src); if (t) t.destroy(); } catch (e) {} reject(new Error('aucun pair trouvé en 90 s (torrent sans source en ligne ?)' + (clientErr ? ' · ' + clientErr : ''))); }, 90000);
    try {
      const opts = { path: dir, destroyStoreOnDestroy: false };
      // trackers publics : seulement pour un lien magnet sans tracker à lui ; jamais pour un torrent privé ou qui a les siens
      // (qBittorrent, qui reçoit ensuite le torrent, s'épuisait sur eux sans jamais joindre le tracker privé)
      if (typeof src === 'string' && !/[?&]tr=/i.test(src) && !saved) opts.announce = TRACKERS;
      const t = c.add(saved || src, opts, t => {
        if (done) return; done = true; clearTimeout(timer); t._cat = cat || ''; t._watched = new Set();
        // Seul le fichier vidéo principal est demandé (pas les bonus, sous-titres…), dans l'ordre ; il ne faut pas tout
        // désélectionner : sans rien à demander, l'appli n'intéresse plus les pairs, qui coupent la connexion (0 source)
        t.deselect(0, t.pieces.length - 1, false);
        /* Chaque flux de lecture (webtorrent, createReadStream) se réserve « de l'endroit lu jusqu'à la fin du fichier » en
           priorité 1 ; webtorrent fait tourner toutes les sélections prioritaires à tour de rôle (une source pleine passe à la
           suivante) : ces grandes plages passaient devant le début, la fin (index du MKV) et la fenêtre de lecture, d'où plus d'une
           minute d'attente avec le film déjà bien avancé ailleurs. Ramenées à la priorité 0 (ordre du fichier, après les nôtres) */
        /* Retrait : webtorrent retire « la première sélection de même plage et même priorité » — à la priorité 0, c'était
           parfois celle d'un AUTRE flux encore ouvert, qui n'était alors plus jamais prévenu de l'arrivée des morceaux
           (lecture bloquée, même fichier complet, 1.63.13). Chaque flux retire maintenant exactement la sienne (sendFile). */
        if (!t._selFix) { t._selFix = true; const s0 = t.select.bind(t), d0 = t.deselect.bind(t);
          t.select = (a, b, p, n) => { if (p !== true) return s0(a, b, p, n); s0(a, b, 0, n); t._lastSel = t._selections.find(x => x.notify === n) || null; };
          t.deselect = (a, b, p) => { if (p !== true) return d0(a, b, p); }; }
        t.files.forEach(f => f.deselect());
        const f = mainFile(t); if (f) f.select();
        /* début ET fin du film demandés en urgence : un MKV range souvent son index (pour se déplacer) à la fin du fichier, et
           le lecteur le lit avant de démarrer ; sans ça, la fin n'arrivait qu'au hasard des sources et un gros fichier
           (20 Go) mettait plus d'une minute à démarrer alors que le téléchargement allait vite */
        if (f && f._startPiece != null && t.pieceLength) try {
          const nh = Math.max(2, Math.ceil(24e6 / t.pieceLength)), ne = Math.max(1, Math.ceil(16e6 / t.pieceLength)), e0 = Math.max(f._startPiece, f._endPiece - ne + 1);
          t.select(f._startPiece, Math.min(f._endPiece, f._startPiece + nh), 3); t.select(e0, f._endPiece, 3);
          t.critical(f._startPiece, Math.min(f._endPiece, f._startPiece + Math.max(1, Math.ceil(16e6 / t.pieceLength)))); t.critical(e0, f._endPiece);
        } catch (e) {}
        idxTouch(t); metaSave(t);
        // fini : confié à qBittorrent, mais seulement après la lecture (fin de lecture → _bg), jamais pendant qu'on l'ouvre
        t.on('done', () => { if (t._bg && !playing(t)) give(t).catch(() => {}); });
        resolve(info(t));
      });
      fastResume(t); calm(t);
      t.on('warning', e => { t._lastWarn = String((e && e.message) || e).slice(0, 200); });
      t.on('error', e => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    } catch (e) { done = true; clearTimeout(timer); reject(e); }
  });
}

// Lien magnet, .torrent en base64, ou adresse d'un .torrent (suivie à la main : une redirection vers un lien magnet est
// reprise telle quelle)
async function fromBody(body) {
  if (/^magnet:\?/i.test(body)) return body;
  if (/^https?:\/\//i.test(body)) {
    let url = body;
    for (let k = 0; k < 5; k++) {
      // « localhost » essayé d'abord en IPv6 (::1) par Node alors que Prowlarr n'écoute souvent qu'en IPv4 : 127.0.0.1 en secours ;
      // erreur réseau : la cause précise (connexion refusée, délai, nom inconnu…) dans le message
      const get = u => fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
      let r;
      try { r = await get(url); if (r.status >= 500) { await pause(1500); r = await get(url); } }   // indexeur en panne passagère : un nouvel essai
      catch (e) {
        const lh = /^(https?:\/\/)(localhost)([:/])/i.exec(url);
        if (lh) { try { r = await get(url.replace(/^(https?:\/\/)localhost/i, '$1127.0.0.1')); } catch (e2) { e = e2; } }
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
  const b = Buffer.from(body, 'base64'); if (b.length < 50) throw new Error('lien magnet ou fichier .torrent attendu');
  return b;
}

/* Plafond intelligent : pleine vitesse tant que la lecture a moins de ≈ 400 Mo d'avance (environ une minute d'un 4K), puis
   15 Mo/s une fois confortable, et sans lecture en cours. Plus vite que le disque n'écrit, les morceaux s'entassaient en
   mémoire (1,3 Go, disque à 100 %, PC figé) ; qBittorrent finit le reste à son rythme. Position de lecture suivie par flux. */
const RD = new Set(), TH = { cur: 0 }, AHEAD = 400e6;
function aheadBytes(t, f, pos) {
  if (!t || !t.ready || t.destroyed || !f || f._startPiece == null) return 0;
  let i = Math.floor((f.offset + Math.max(0, pos)) / t.pieceLength), n = 0, cap = Math.ceil(AHEAD / t.pieceLength) + 1;
  while (i <= f._endPiece && n < cap && t.bitfield.get(i)) { i++; n++; }
  return i > f._endPiece ? Infinity : n * t.pieceLength;
}
function throttleTick() {
  if (!client || client.destroyed) return;
  let need = false;
  for (const r of RD) if (aheadBytes(r.t, r.f, r.pos) < AHEAD) need = true;
  const want = need ? -1 : 15e6;
  if (want !== TH.cur) { try { client.throttleDownload(want); TH.cur = want; } catch (e) {} }
}
setInterval(throttleTick, 2000);
function sendFile(t, f, req, res) {
  const size = f.length, m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (m) { if (m[1]) start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); if (!m[1] && m[2]) { start = Math.max(0, size - +m[2]); end = size - 1; } }
  if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
  const type = /\.mp4|\.m4v$/i.test(f.name) ? 'video/mp4' : /\.webm$/i.test(f.name) ? 'video/webm' : 'video/x-matroska';
  res.writeHead(m ? 206 : 200, Object.assign({ 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': type, 'Cache-Control': 'no-store' },
    m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}));
  if (req.method === 'HEAD') return res.end();
  const st = f.createReadStream({ start, end }), mySel = t && t._lastSel; if (t) t._lastSel = null;
  // sélection de CE flux retirée à sa fermeture (voir _selFix dans addWt)
  if (mySel) res.on('close', () => { try { if (t.destroyed) return; const i = t._selections.indexOf(mySel); if (i >= 0) { t._selections.splice(i, 1); t._updateSelections(); } } catch (e) {} });
  if (t) { const r = { t, f, pos: start, st, at: Date.now(), t0: Date.now(), n: 0 }; RD.add(r); throttleTick();
    /* journal (ranger.log) : passage attendu plus de 2 s avant ses premiers octets — où, et combien de temps (démarrage lent) */
    st.on('data', b => { if (!r.n++ && Date.now() - r.t0 > 2000) RG.log('lecture ' + t.name.slice(0, 40) + ' : passage à ' + (start / size * 100).toFixed(1) + ' % reçu en ' + ((Date.now() - r.t0) / 1000).toFixed(1) + ' s (fichier à ' + Math.round(f.progress * 100) + ' %, ' + (t.wires || []).length + ' sources)');
      r.pos += b.length; r.at = Date.now(); });
    res.on('close', () => { RD.delete(r); }); }
  /* Lecteur qui saute (index en fin de fichier, déplacement) : la demande la plus récente passe avant les autres. Sans ça,
     webtorrent sert ses sélections dans l'ordre d'arrivée et la première (tout le fichier depuis le début) passe d'abord :
     la fin n'arrivait qu'avec le fichier presque entier. */
  if (t && !t.destroyed && t.ready && f._startPiece != null && t.pieceLength) {
    /* priorité aux ≈ 64 Mo qui suivent l'endroit LU (pas seulement celui demandé au départ) : la fenêtre avance avec la lecture,
       tous les 16 Mo lus. Avant, seuls les 32 premiers Mo étaient prioritaires ; ensuite la lecture rattrapait le
       téléchargement et le film coupait. Fenêtre limitée (pas tout le fichier) : processeur ménagé */
    const pc = b => Math.max(f._startPiece, Math.min(f._endPiece, Math.floor((f.offset + b) / t.pieceLength))), pEnd = pc(end);
    let cur = null, at = -1;
    const win = pos => {
      if (t.destroyed) return; const p0 = pc(pos), p1 = Math.min(pEnd, p0 + Math.max(2, Math.ceil(64e6 / t.pieceLength)));
      if (cur && cur[0] === p0) return;
      const prio = t._prioN = (t._prioN || 1) + 1;
      /* « urgents » : les ≈ 16 Mo à l'endroit lu (avant : 1 ou 2 morceaux). Un morceau urgent peut être redemandé à une source
         plus rapide quand celle qui l'a pris traîne ; sans ça, la lecture restait bloquée sur un morceau confié à une source
         lente pendant que les autres téléchargeaient loin devant (film déjà à 30 % au démarrage) */
      try { if (cur) t.deselect(cur[0], cur[1], cur[2]); t.select(p0, p1, prio); t.critical(p0, Math.min(p1, p0 + Math.max(1, Math.ceil(16e6 / t.pieceLength)))); } catch (e) {}
      cur = [p0, p1, prio]; at = pos;
    };
    win(start);
    st.on('data', () => { const r = [...RD].find(x => x.f === f && x.t === t && x.st === st); const pos = r ? r.pos : at; if (pos - at >= 16e6) win(pos); });
    res.on('close', () => { try { if (!t.destroyed && cur) t.deselect(cur[0], cur[1], cur[2]); } catch (e) {} });
  }
  st.on('error', () => { try { res.destroy(); } catch (e) {} });
  res.on('close', () => { try { st.destroy(); } catch (e) {} });
  st.pipe(res);
}

// Envoi à qBittorrent (interface web locale, réglée par l'installateur de la médiathèque : port 8085, sans mot de passe
// depuis ce PC). qBittorrent n'est pas un service Windows : s'il n'est pas lancé, l'appli le démarre et attend son
// interface web ; s'il demande une connexion, elle se connecte avec le mot de passe gardé par l'installateur.
const QBT_EXE = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'qBittorrent', 'qbittorrent.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'qBittorrent', 'qbittorrent.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'qBittorrent', 'qbittorrent.exe')];
let qbtCookie = '';
const pause = ms => new Promise(r => setTimeout(r, ms));
async function qbtUp(base) { try { await fetch(base + '/api/v2/app/version', { signal: AbortSignal.timeout(3000) }); return true; } catch (e) { return false; } }
async function qbtLogin(base) {
  const mdp = ['C:\\Mediatheque\\qbittorrent-mdp.txt'].map(f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return ''; } }).find(Boolean);
  if (!mdp) throw new Error('qBittorrent demande une connexion : Outils › Options › Interface web, cochez « Ignorer l\'authentification pour les clients sur l\'hôte local »');
  const r = await fetch(base + '/api/v2/auth/login', { method: 'POST', body: new URLSearchParams({ username: 'admin', password: mdp }) });
  const c = (r.headers.get('set-cookie') || '').match(/SID=[^;]+/);
  if (!r.ok || !c) throw new Error('qBittorrent refuse la connexion (identifiant admin et mot de passe de C:\\Mediatheque\\qbittorrent-mdp.txt)');
  qbtCookie = c[0];
}
async function qbtEnsure(base) {
  if (!(await qbtUp(base))) {
    const exe = QBT_EXE.find(f => { try { return fs.existsSync(f); } catch (e) { return false; } });
    if (!exe) throw new Error('qBittorrent n\'est pas installé sur ce PC (installateur de la médiathèque, ou qbittorrent.org)');
    require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
    let up = false; for (let k = 0; k < 20 && !up; k++) { await pause(1000); up = await qbtUp(base); }
    const port = new URL(base).port;
    if (!up) throw new Error('qBittorrent est lancé mais son interface web ne répond pas sur le port ' + port + ' : Outils › Options › Interface web, activez-la sur le port ' + port);
  }
}
async function qbtAdd(url, category, port) {
  const base = 'http://127.0.0.1:' + port;
  await qbtEnsure(base);
  const send = () => fetch(base + '/api/v2/torrents/add', { method: 'POST', body: new URLSearchParams({ urls: url, category, sequentialDownload: 'true', firstLastPiecePrio: 'true' }), headers: qbtCookie ? { Cookie: qbtCookie } : {} });
  let r = await send();
  if (r.status === 403 || r.status === 401) { await qbtLogin(base); r = await send(); }
  // qBittorrent 5.1 et plus : 202 et compte rendu JSON (success_count, failure_count, pending_count) ; avant : « Ok. » ou « Fails. »
  const t = (await r.text()).trim();
  if (!r.ok) throw new Error('qBittorrent répond ' + r.status + (t ? ' ' + t.slice(0, 120) : ''));
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  const failed = j && typeof j === 'object' ? !(j.success_count > 0 || j.pending_count > 0 || (j.added_torrent_ids || []).length) && j.failure_count > 0 : /^fails/i.test(t);
  if (failed) throw new Error('torrent refusé par qBittorrent (déjà dans sa liste, ou lien invalide)');
}
/* ---------- Un seul téléchargement : l'appli et qBittorrent dans le même dossier ----------
   Lecture : l'appli télécharge dans le dossier de qBittorrent (lu dans ses réglages). Fin de lecture (ou appli fermée, au
   lancement suivant) : si le film a bien commencé, le torrent est confié à qBittorrent dans ce même dossier ; il contrôle ce
   qui est déjà là, ne télécharge que le reste et partage ensuite (ratio). Relu plus tard : fini, il est lu depuis le disque ;
   pas fini, l'appli le reprend le temps de la lecture (morceaux déjà terminés repris de qBittorrent), puis le rend. */
const QBT = 'http://127.0.0.1:8085', QDIR = path.join(DIR, '.qbtdir'), QB = new Map();
const QSTR = require('./qstream'); QSTR.init((p, o) => qbt(p, o));
async function qbt(p, opts) {
  opts = opts || {};
  const go = () => fetch(QBT + p, { method: opts.method || 'GET', body: opts.body, signal: AbortSignal.timeout(opts.timeout || 8000), headers: qbtCookie ? { Cookie: qbtCookie } : {} });
  let r = await go(); if (r.status === 403 || r.status === 401) { await qbtLogin(QBT); r = await go(); }
  if (opts.raw && r.ok) return Buffer.from(await r.arrayBuffer());
  const t = await r.text(); if (!r.ok) throw new Error('qBittorrent répond ' + r.status + ' ' + t.slice(0, 80));
  try { return JSON.parse(t); } catch (e) { return t; }
}
const form = o => new URLSearchParams(o);
function bufHash(b) { try { return require('parse-torrent')(b).infoHash || ''; } catch (e) { return ''; } }
// assez avancé pour valoir la peine d'être fini et partagé (sinon : gardé une semaine comme avant, puis supprimé)
const worth = t => { if (!t || !t.ready) return false; const f = mainFile(t); return (f && f.progress >= 0.05) || t.downloaded > 300e6; };
let qdir = ''; try { qdir = fs.readFileSync(QDIR, 'utf8').trim(); } catch (e) {}
async function dlDir() {
  if (await qbtUp(QBT)) try {
    const p = await qbt('/api/v2/app/preferences');
    if (p && p.save_path) { qdir = path.resolve(p.save_path); fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(QDIR, qdir); }
  } catch (e) {}
  try { if (qdir) { fs.mkdirSync(qdir, { recursive: true }); return qdir; } } catch (e) {}
  return DIR;
}
const VID = n => VIDEO.test(n);
// fichier d'un épisode : S01E05 / 1x05 / E05 dans son nom
const epRe = e => [new RegExp('S0*' + e.s + '[ ._-]?E0*' + e.n + '(?!\\d)', 'i'), new RegExp('(^|\\D)' + e.s + 'x0*' + e.n + '(?!\\d)', 'i')];
// liste complète des torrents de qBittorrent, gardée 15 s (ronds de téléchargement : appelée souvent, fiche ouverte)
let QL = { at: 0, l: null };
async function qbtList() { if (QL.l && Date.now() - QL.at < 15000) return QL.l; const l = await qbt('/api/v2/torrents/info').catch(() => null); QL = { at: Date.now(), l }; return l; }
async function qbtHas(h) {
  if (!(await qbtUp(QBT))) return null;
  const l = await qbt('/api/v2/torrents/info?hashes=' + h); const t = Array.isArray(l) && l[0]; if (!t) return null;
  const files = await qbt('/api/v2/torrents/files?hash=' + h); if (!Array.isArray(files)) return null;
  // lu depuis le disque seulement si toutes les vidéos sont là (épisodes pas gardés : repris par l'appli, qui les télécharge)
  // épisodes écartés (priorité 0, saison gardée en partie) : ne comptent pas, sinon le torrent était retiré de qBittorrent
  // pour être repris par l'appli, et parfois perdu (jamais rendu)
  const vids = files.filter(f => VID(f.name)), kept = vids.filter(f => f.priority > 0), done = kept.length > 0 && kept.every(f => f.progress >= 1);
  const q = { h, t, files, done, save: t.save_path,
    info: { id: h, name: t.name, files: files.map((f, i) => ({ i: f.index != null ? f.index : i, name: path.basename(f.name), size: f.size, video: VID(f.name) })),
      progress: 1, peers: 0, known: 0, down: 0, up: 0, warn: '', err: '', qbt: true } };
  return q;
}
// fichiers à jour (avancement) d'un torrent laissé à qBittorrent, relus au plus toutes les 2 s
async function qFiles(q) {
  if (!q.fAt || Date.now() - q.fAt > 2000) { const l = await qbt('/api/v2/torrents/files?hash=' + q.h).catch(() => null); if (Array.isArray(l)) q.files = l; q.fAt = Date.now(); }
  return q.files;
}
const qFile = (q, i) => q.files.find((x, k) => (x.index != null ? x.index : k) === i);
async function qbtGiveBuf(buf, h, dir, cat, watched) {
  await qbtEnsure(QBT);
  const fd = new FormData();
  fd.append('torrents', new Blob([buf], { type: 'application/x-bittorrent' }), h + '.torrent');
  fd.append('savepath', dir); fd.append('category', cat || ''); fd.append('tags', 'lecteur');
  fd.append('autoTMM', 'false'); fd.append('contentLayout', 'Original'); fd.append('useDownloadPath', 'false');
  fd.append('skip_checking', 'true');               // fini et vérifié par l'appli : partagé tout de suite, sans tout relire
  const r = String(await qbt('/api/v2/torrents/add', { method: 'POST', body: fd, timeout: 30000 }));
  if (/^fails/i.test(r.trim()) && !(await qbtHas(h).catch(() => null))) throw new Error('torrent refusé par qBittorrent');
  const o = idxRead(); if (o[h]) { o[h].qbt = 1; delete o[h].give; idxWrite(o); }
  if (watched && watched.length) qbtOnly(h, watched).catch(() => {});
}
/* Saison complète (ou film avec bonus) : qBittorrent ne finit que les vidéos regardées ; les autres épisodes ne sont pas
   téléchargés (priorité « ne pas télécharger »). Relu plus tard, un nouvel épisode regardé s'ajoute à la liste. */
async function qbtOnly(h, watched) {
  const keep = new Set(watched);
  for (let k = 0; k < 15; k++) {                          // le torrent apparaît dans qBittorrent après quelques instants
    const files = await qbt('/api/v2/torrents/files?hash=' + h).catch(() => null);
    if (Array.isArray(files) && files.length) {
      const off = files.map((f, i) => [f.index != null ? f.index : i, f]).filter(([i, f]) => VID(f.name) && !keep.has(i)).map(([i]) => i);
      if (off.length) await qbt('/api/v2/torrents/filePrio', { method: 'POST', body: form({ hash: h, id: off.join('|'), priority: '0' }) });
      return;
    }
    await pause(1000);
  }
}
/* Téléchargement TERMINÉ (vidéos voulues complètes) → qBittorrent, pour le partage : ajouté sans recontrôle (morceaux déjà
   vérifiés par l'appli), il partage tout de suite ; rangé ensuite dans Ma médiathèque. Envoi raté : réessayé plus tard. */
async function give(t) {
  if (!t || t.destroyed || t._giving || blocked || !t.ready) return;
  const watched = [...(t._watched || [])].filter(i => t.files[i]);
  const want = watched.length ? watched.map(i => t.files[i]) : [mainFile(t)].filter(Boolean);
  if (!want.length || want.some(f => f.progress < 1)) return;
  t._giving = true;
  const buf = cleanTorrent(t.torrentFile), h = t.infoHash, dir = t.path || DIR, cat = t._cat || '', w = want.map(f => t.files.indexOf(f));
  idxTouch(t, { bg: 1, w });                                           // repris au lancement suivant si l'envoi échoue
  try {
    if (!(await qbtUp(QBT))) await qbtEnsure(QBT);
    await new Promise(r => { try { t.destroy({ destroyStore: false }, () => r()); } catch (e) { r(); } });
    await qbtGiveBuf(buf, h, dir, cat, w);
    const o = idxRead(); if (o[h]) { delete o[h].bg; o[h].qbt = 1; idxWrite(o); }
    RG.log('fini dans l\'appli, confié à qBittorrent pour le partage : ' + t.name);
    rangeSoon(h, t.name);
  } catch (e) { RG.log('envoi à qBittorrent raté (' + e.message + ') : ' + t.name + ', réessayé au prochain lancement'); }
  bgKick();
}
/* en lecture : un flux de ce torrent qui lit (données reçues il y a moins de 15 s), ou qui attend des morceaux (flux pas
   freiné par le lecteur). Une connexion restée ouverte sans rien lire (lecteur en pause ou fermé qui garde le fichier) ne
   compte plus : le film était affiché « En lecture » et les autres téléchargements restaient en pause. */
const rdLive = r => Date.now() - (r.at || 0) < 15000 || (typeof r.st.isPaused === 'function' && !r.st.isPaused() && !r.st.destroyed);
const playing = t => [...RD].some(r => r.t === t && rdLive(r)) || t._playing != null && Date.now() - (t._lastRead || 0) < 15000;
/* ---------- Arrière-plan : films commencés finis par l'appli ----------
   Pendant une lecture, les autres torrents sont en pause (toute la connexion pour le film) ; ensuite ils reprennent. */
function bgKick() {
  if (!client || client.destroyed) return;
  const live = client.torrents.filter(t => t.ready && playing(t));
  client.torrents.forEach(t => {
    if (!t.ready || t._giving) return;
    // mis en pause dans la fenêtre Téléchargements : rien ne se télécharge (pas même en arrière-plan) jusqu'à la reprise
    // disque presque plein (moins de 20 Go libres) : téléchargements en arrière-plan en pause (le film en lecture continue)
    if (DISK.low && !live.includes(t)) { if (!t._held) { t._held = true; try { t.files.forEach(f => f.deselect()); t.pause(); (t.wires || []).slice().forEach(w => w.destroy()); } catch (e) {} } return; }
    if (t._upause && !live.includes(t)) { if (!t._held) { t._held = true; try { t.files.forEach(f => f.deselect()); t.pause(); (t.wires || []).slice().forEach(w => w.destroy()); } catch (e) {} } return; }
    if (live.length && !live.includes(t) && !(t._pre && Date.now() - t._pre < 20 * 60e3)) { if (!t._held) { t._held = true; try { t.files.forEach(f => f.deselect()); t.pause(); (t.wires || []).slice().forEach(w => w.destroy()); } catch (e) {} } return; }
    if (t._held && !blocked) { t._held = false; try { t.resume(); } catch (e) {} if (t._bg) bgSelect(t); }
    if (t._bg && !live.includes(t)) { if (t.done || t.progress >= 1 || (t._watched && [...t._watched].every(i => t.files[i] && t.files[i].progress >= 1))) give(t).catch(() => {}); }
  });
}
// vidéos regardées (sinon la principale) demandées en entier, dans l'ordre
function bgSelect(t) {
  if (!t || !t.ready || t.destroyed) return;
  const ids = [...(t._watched || [])].filter(i => t.files[i]); const fs0 = ids.length ? ids.map(i => t.files[i]) : [mainFile(t)].filter(Boolean);
  fs0.forEach(f => { try { f.select(); } catch (e) {} });
}
setInterval(bgKick, 5000);
/* Espace disque : au moins 20 Go libres gardés sur le disque des téléchargements (et celui des fichiers temporaires).
   En dessous : téléchargements en arrière-plan de l'appli en pause, et ceux de qBittorrent lancés par l'appli arrêtés ;
   repris tout seuls au-dessus de 22 Go (marge : pas de va-et-vient). La page affiche l'alerte (/torrent/disk) */
const DISK_MIN = 20e9, DISK_OK = 22e9, DISK = { free: 0, total: 0, low: false, at: 0, qp: [] };
async function diskTick() {
  const dirs = [...new Set([qdir, DIR].filter(Boolean))]; let free = Infinity, total = 0;
  for (const d of dirs) { try { fs.mkdirSync(d, { recursive: true }); const st = fs.statfsSync(d), f = st.bavail * st.bsize; if (f < free) { free = f; total = st.blocks * st.bsize; } } catch (e) {} }
  if (free === Infinity) return; DISK.free = free; DISK.total = total; DISK.at = Date.now();
  const was = DISK.low; DISK.low = was ? free < DISK_OK : free < DISK_MIN;
  if (DISK.low && !was) {
    bgKick();
    if (await qbtUp(QBT)) { const l = await qbt('/api/v2/torrents/info?filter=downloading&tag=lecteur').catch(() => null);
      const hs = (Array.isArray(l) ? l : []).map(x => String(x.hash || '').toLowerCase()).filter(h => /^[0-9a-f]{40}$/.test(h));
      if (hs.length) { const b = () => new URLSearchParams({ hashes: hs.join('|') }); await qbt('/api/v2/torrents/stop', { method: 'POST', body: b() }).catch(() => qbt('/api/v2/torrents/pause', { method: 'POST', body: b() })).catch(() => {}); DISK.qp = hs; QL.at = 0; } }
  }
  if (!DISK.low && was) {
    bgKick();
    if (DISK.qp.length && await qbtUp(QBT)) { const b = () => new URLSearchParams({ hashes: DISK.qp.join('|') }); await qbt('/api/v2/torrents/start', { method: 'POST', body: b() }).catch(() => qbt('/api/v2/torrents/resume', { method: 'POST', body: b() })).catch(() => {}); DISK.qp = []; QL.at = 0; }
  }
}
setInterval(() => { diskTick().catch(() => {}); }, 60e3); setTimeout(() => diskTick().catch(() => {}), 5e3);
// lancement : téléchargements pas finis (appli fermée avant la fin) repris
async function bgResume() {
  if (blocked || !vpnUp()) return;
  const o = idxRead();
  for (const [h, e] of Object.entries(o)) {
    if (!(e.bg || e.give) || e.qbt || (client && client.get(h))) continue;
    let buf = null; try { buf = cleanTorrent(fs.readFileSync(path.join(META, h + '.torrent'))); } catch (er) { continue; }
    if (await qbtHas(h).catch(() => null)) { o[h].qbt = 1; delete o[h].bg; delete o[h].give; idxWrite(o); continue; }   // déjà partagé
    RG.log('reprise en arrière-plan : ' + (e.name || h) + ' (contrôle des fichiers déjà reçus)');
    try { const i = await addWt(buf, e.cat || '', e.dir || DIR), t = getClient().get(i.id); if (!t) continue;
      t._bg = true; t._upause = !!e.up; t._watched = new Set((e.w || []).filter(k => t.files[k])); t.files.forEach(f => f.deselect()); bgSelect(t); RG.log('téléchargement repris en arrière-plan : ' + t.name); }
    catch (er) {}
  }
  bgKick();
}
// encore du travail (processus gardé ouvert après la fermeture de l'appli) : téléchargement en arrière-plan pas fini
/* rangé dans Ma médiathèque dès l'envoi à qBittorrent (sans attendre le passage des 10 min, ni que l'appli soit ouverte :
   le moteur reste lancé le temps du rangement). qBittorrent met quelques secondes à charger le torrent : réessayé 6 fois */
const RGN = { n: 0 };
async function rangeSoon(h, name) {
  RGN.n++;
  try { for (let k = 0; k < 6; k++) { await pause(5000); const r = await RG.rangeAll(h).catch(e => [String(e.message)]);
    const x = (r && r[0]) || ''; if (x && !/pas fini|fichiers inconnus/.test(x)) { RG.log('rangement après envoi : ' + x); break; }
    if (k === 5) RG.log('rangement après envoi : ' + (x || 'torrent pas encore vu par qBittorrent') + ' — ' + name); } }
  finally { RGN.n--; }
}
const busy = () => RGN.n > 0 || !!client && !client.destroyed && client.torrents.some(t => t._bg && !t._giving && !t._upause && !blocked);
/* Torrents déjà confiés à qBittorrent avec les trackers publics en trop : retirés (s'il reste le tracker du torrent), puis
   annonce immédiate au bon tracker. Une fois au lancement. */
async function qbtFixTrackers() {
  if (!(await qbtUp(QBT))) return;
  const l = await qbt('/api/v2/torrents/info?tag=lecteur').catch(() => null);
  for (const t of Array.isArray(l) ? l : []) {
    const tr = await qbt('/api/v2/torrents/trackers?hash=' + t.hash).catch(() => null); if (!Array.isArray(tr)) continue;
    const urls = tr.map(x => x.url).filter(x => /^(https?|udp):/i.test(x)), pub = urls.filter(x => TRACKERS.includes(x));
    if (!pub.length || pub.length === urls.length) continue;
    await qbt('/api/v2/torrents/removeTrackers', { method: 'POST', body: form({ hash: t.hash, urls: pub.join('|') }) }).catch(() => {});
    await qbt('/api/v2/torrents/reannounce', { method: 'POST', body: form({ hashes: t.hash }) }).catch(() => {});
  }
}
// épisode suivant d'une saison complète : son début (≈ 64 Mo) demandé d'avance, pendant la fin de l'épisode en cours
function prefetch(t, f) {
  if (!t || !t.ready || !f || f._startPiece == null) return false;
  const n = Math.max(2, Math.ceil(64e6 / t.pieceLength));
  t.select(f._startPiece, Math.min(f._endPiece, f._startPiece + n), 1);
  t.select(Math.max(f._startPiece, f._endPiece - 1), f._endPiece, 1);   // fin du fichier (index de certains formats)
  return true;
}
const diskFile = (q, i) => { const f = qFile(q, i); if (!f) return null;
  const p = path.join(q.save, f.name); return { name: path.basename(f.name), length: f.size, createReadStream: o => fs.createReadStream(p, o) }; };
/* Torrent fermé, gardé par l'appli (dossier de l'appli ou de qBittorrent, pas encore confié) : avancement de chaque fichier
   d'après les morceaux reçus notés à la fermeture (index) et sa description gardée (.meta) */
function keptFiles(h) {
  const e = idxRead()[h]; if (!e || !e.bf || !e.np) return null;
  let tor; try { tor = require('parse-torrent')(cleanTorrent(fs.readFileSync(path.join(META, h + '.torrent')))); } catch (er) { return null; }
  if (!tor || !tor.files || tor.pieces.length !== e.np) return null;
  const bf = Buffer.from(e.bf, 'base64'), has = i => !!(bf[i >> 3] & (128 >> (i & 7))), L = tor.pieceLength;
  return tor.files.map((f, i) => {
    if (!f.length) return { i, name: f.name, size: 0, p: 1 };
    const a = Math.floor(f.offset / L), b = Math.floor((f.offset + f.length - 1) / L); let n = 0;
    for (let k = a; k <= b; k++) if (has(k)) n++;
    return { i, name: f.name, size: f.length, p: n / (b - a + 1) };
  });
}
// Renvoie true si la requête concernait les torrents
/* Fermeture de l'appli : chaque torrent ouvert assez avancé est confié à qBittorrent tout de suite (lancé s'il ne tourne
   pas), qui continue le téléchargement et le partage ; qBittorrent est aussi lancé s'il garde déjà des torrents de l'appli.
   Fait par le processus des torrents, qui survit quelques secondes à l'appli. */
async function finish() {
  if (!client || client.destroyed) return;
  client.torrents.slice().forEach(t => { if (t._bg) { idxTouch(t, { bg: 1, w: [...(t._watched || [])] }); return; }
    if (worth(t)) { t._bg = true; bgSelect(t); idxTouch(t, { bg: 1, w: [...(t._watched || [])] }); } else { try { idxTouch(t); t.destroy({ destroyStore: false }); } catch (e) {} } });
  bgKick();
}
const QNV = new Set();   // empreintes vérifiées sans vidéo (musique, livres, logiciels…) : jamais montrées
const QVF = new Map();   // empreinte → nom du fichier vidéo principal dans qBittorrent
module.exports = function handleTorrent(req, res, u) {
  if (!u.pathname.startsWith('/torrent/')) return false;
  const json = (o, code) => { res.writeHead(code || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  // blocage sans VPN (décidé par la page) : torrents en pause, connexions coupées, aucun nouveau torrent
  if (u.pathname === '/torrent/guard') {
    if (u.searchParams.has('g')) { VG.on = u.searchParams.get('g') === '1'; VG.pat = u.searchParams.get('pat') || ''; VG.ifn = u.searchParams.get('ifn') || ''; vgSave(); }
    setBlocked(u.searchParams.get('block') === '1' || !vpnUp());
    json({ ok: true, blocked, leak: ROUTE.why }); return true;
  }
  // VPN coupé : rien ne se télécharge ; seul un torrent déjà fini dans qBittorrent se lit (depuis le disque, voir /torrent/add)
  if (blocked && (u.pathname === '/torrent/qbt' || (u.pathname === '/torrent/add' && !/^[0-9a-f]{40}$/i.test(u.searchParams.get('h') || '')))) { json({ error: VPN_MSG }, 403); return true; }
  // envoi à qBittorrent : sans le module torrent de l'appli
  if (u.pathname === '/torrent/qbt' && req.method === 'POST') {
    const parts = []; req.on('data', b => parts.push(b));
    req.on('end', async () => {
      let o; try { o = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch (e) { return json({ error: 'demande illisible' }, 400); }
      if (!/^(magnet:\?|https?:\/\/)/i.test(o.url || '')) return json({ error: 'lien attendu' }, 400);
      try { await qbtAdd(o.url, String(o.category || ''), +o.port || 8085); json({ ok: true }); } catch (e) { json({ error: e.message }, 502); }
    });
    return true;
  }
  let c;
  try { c = getClient(); } catch (e) { json({ error: 'module torrent indisponible : ' + e.message }, 500); return true; }
  // .torrent demandé d'avance (fiche ouverte) : gardé dans .meta, l'ajout au clic n'attend plus l'indexeur
  if (u.pathname === '/torrent/meta' && req.method === 'POST') {
    const parts = []; req.on('data', b => parts.push(b));
    req.on('end', async () => {
      const h = (u.searchParams.get('h') || '').toLowerCase(), body = Buffer.concat(parts).toString().trim();
      if (!/^[0-9a-f]{40}$/.test(h) || !/^https?:\/\//i.test(body)) return json({ error: 'paramètres' }, 400);
      if (c.get(h) || fs.existsSync(path.join(META, h + '.torrent'))) return json({ ok: true, had: true });
      try { const src = await fromBody(body); if (!Buffer.isBuffer(src) || bufHash(src) !== h) return json({ ok: false });
        fs.mkdirSync(META, { recursive: true }); fs.writeFileSync(path.join(META, h + '.torrent'), src); json({ ok: true }); }
      catch (e) { json({ error: e.message }, 502); }
    });
    return true;
  }
  if (u.pathname === '/torrent/add' && req.method === 'POST') {
    RG.log('ajout ' + (u.searchParams.get('title') || u.searchParams.get('h') || '?') + ' : reçu par le moteur torrent' + (blocked ? ' (VPN coupé)' : ''));
    const parts = []; req.on('data', b => parts.push(b));
    req.on('end', async () => {
      const body = Buffer.concat(parts).toString().trim();
      if (blocked) { const q = await qbtHas((u.searchParams.get('h') || '').toLowerCase()).catch(() => null); if (!(q && q.done)) return json({ error: VPN_MSG }, 403); }
      // torrent déjà connu (ouvert, dans qBittorrent ou sa description gardée) : pas besoin de redemander le .torrent à l'indexeur
      const h = (u.searchParams.get('h') || '').toLowerCase();
      const known = /^[0-9a-f]{40}$/.test(h) ? (async () => { if (c.get(h) || fs.existsSync(path.join(META, h + '.torrent'))) return 'magnet:?xt=urn:btih:' + h; const q = await qbtHas(h).catch(() => null); return q ? 'magnet:?xt=urn:btih:' + h : null; })() : Promise.resolve(null);
      // durées pour le chronométrage de la mise en route (page) : .torrent auprès de l'indexeur, puis torrent prêt
      const t0 = Date.now(); let t1 = 0;
      const hint = () => ({ kind: u.searchParams.get('cat') === 'series' ? 'series' : 'movie', tmdb: +u.searchParams.get('tmdb') || 0, title: u.searchParams.get('title') || '', orig: u.searchParams.get('orig') || '', year: +u.searchParams.get('year') || 0 });
      // journal : durée de chaque étape (diagnostic d'une mise en route bloquée)
      const nm = u.searchParams.get('title') || h || '?', ot = client ? client.torrents.length : 0;
      RG.log('ajout ' + nm + ' : demandé (' + ot + ' torrent(s) déjà ouverts' + (blocked ? ', VPN coupé' : '') + ')');
      known.then(k => k || fromBody(body)).then(src => { t1 = Date.now(); RG.log('ajout ' + nm + ' : .torrent reçu en ' + ((t1 - t0) / 1000).toFixed(1) + ' s'); return add(src, u.searchParams.get('cat') || ''); })
        .then(i => { RG.log('ajout ' + nm + ' : prêt en ' + ((Date.now() - t1) / 1000).toFixed(1) + ' s' + (i && i.qbt ? ' (qBittorrent)' : '')); if (u.searchParams.get('cat') && i && i.id) RG.hintSave(i.id, hint()); json(Object.assign({}, i, { ms: { torrent: t1 - t0, ready: Date.now() - t1 } })); },
          e => { RG.log('ajout ' + nm + ' : échec après ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s : ' + (e.message || e)); json({ error: e.message || String(e) }, 504); });
    });
    return true;
  }
  /* Supprimer un torrent et ses fichiers (corbeille de la page) : fermé dans l'appli, retiré de qBittorrent avec ses fichiers,
     ou fichiers effacés du dossier de téléchargement ; oublié de l'index. Seulement depuis la page du lecteur. */
  if (u.pathname === '/torrent/delete' && req.method === 'POST') {
    const o0 = String(req.headers.origin || '');
    if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { json({ error: 'refusé' }, 403); return true; }
    (async () => {
      const h = String(u.searchParams.get('id') || '').toLowerCase(); if (!/^[0-9a-f]{40}$/.test(h)) return json({ error: 'id' }, 400);
      const o = idxRead(), e = o[h], t = c.get(h);
      if (t) await new Promise(r => { try { t.destroy({ destroyStore: true }, () => r()); } catch (er) { r(); } });
      // exemplaire rangé dans Ma médiathèque (Films, Séries) : supprimé aussi, sinon le disque ne gagne rien
      let lib = { n: 0 }; try { lib = await RG.unrange(h); } catch (er) {}
      if (await qbtUp(QBT)) await qbt('/api/v2/torrents/delete', { method: 'POST', body: new URLSearchParams({ hashes: h, deleteFiles: 'true' }) }).catch(() => {});
      if (e && e.name) try { fs.rmSync(path.join(e.dir || DIR, e.name), { recursive: true, force: true }); } catch (er) {}
      delete o[h]; idxWrite(o); QB.delete(h); QL.at = 0;
      json({ ok: true, lib: lib.n || 0 });
    })().catch(er => json({ error: er.message }, 500));
    return true;
  }
  // torrents gardés sur le PC (lus depuis moins d'une semaine) : nom, taille, part reçue, dernière lecture
  if (u.pathname === '/torrent/list') { (async () => {
    const o = idxRead(), qp = {}, qs = {}, qx = {};
    let qOk = false, qh = Object.keys(o).filter(h => o[h].qbt);
    /* tous les torrents de qBittorrent, y compris ceux ajoutés directement dedans : les films et séries (nom de fichier
       vidéo ou de sortie vidéo) sont repris dans la liste de l'appli (ext : pas lancé par l'appli) */
    if (await qbtUp(QBT)) { const l = await qbt('/api/v2/torrents/info').catch(() => null); if (Array.isArray(l)) { qOk = true;
      let add = false; l.forEach(x => { const h = String(x.hash || '').toLowerCase(); if (!/^[0-9a-f]{40}$/.test(h) || o[h] || QNV.has(h) || x.state === 'missingFiles') return;
        if (!(VIDEO.test(x.name || '') || /\b(2160p|1080p|720p|480p|x26[45]|h\.?26[45]|hevc|av1|web[ .-]?(dl|rip)?|blu-?ray|bdrip|brrip|dvdrip|hdtv|remux|french|truefrench|multi|vostfr|vff|s\d{1,2}e\d{1,3}|s\d{1,2}|saison)\b/i.test(x.name || ''))) return;
        o[h] = { qbt: true, ext: 1, name: x.name || '', size: x.size || x.total_size || 0, at: ((x.completion_on > 0 ? x.completion_on : x.added_on) || 0) * 1000 }; add = true; });
      /* ajoutés directement dans qBittorrent : montrés seulement s'ils contiennent vraiment une vidéo (fichier vidéo de 50 Mo
         et plus) — avant, un nom avec « MULTI », « FRENCH » ou « WEB » suffisait (albums, livres, logiciels) ; vérifié une fois */
      const chk = Object.keys(o).filter(h => o[h].ext && !o[h].vv).slice(0, 15);
      await Promise.all(chk.map(async h => { const f = await qbt('/api/v2/torrents/files?hash=' + h).catch(() => null); if (!Array.isArray(f) || !f.length) return;   // (liste des fichiers pas encore connue : décidé plus tard)
        const v = f.filter(z => VIDEO.test(z.name || '') && (z.size || 0) >= 50e6).sort((a, b) => b.size - a.size)[0];
        if (v) { o[h].vv = 1; QVF.set(h, path.basename(v.name)); } else { QNV.add(h); delete o[h]; } add = true; }));
      if (add) idxWrite(o); qh = Object.keys(o).filter(h => o[h].qbt);
      const set = new Set(qh); l.filter(x => set.has(String(x.hash || '').toLowerCase())).forEach(x => { qp[x.hash] = x.state === 'missingFiles' ? -1 : x.progress; if (/^(paused|stopped)/.test(x.state || '')) qs[x.hash] = 1; qx[x.hash] = { name: x.name || '', size: x.size || x.total_size || 0, down: x.dlspeed || 0, eta: x.eta > 0 && x.eta < 8640000 ? x.eta : 0, peers: x.num_seeds || 0, stalled: /stalled|meta/i.test(x.state || '') }; }); } }
    /* torrent de qBittorrent sans numéro d'épisode dans son nom : nom de son plus gros fichier vidéo, demandé une fois (gardé) */
    if (qOk) await Promise.all(qh.filter(h => qx[h] && !QVF.has(h) && !/S\d{1,2}[ ._-]?E\d|\d{1,2}x\d{2}/i.test(qx[h].name)).slice(0, 10).map(async h => {
      const f = await qbt('/api/v2/torrents/files?hash=' + h).catch(() => null);
      if (Array.isArray(f)) { const v = f.filter(z => VIDEO.test(z.name || '')).sort((a, b) => b.size - a.size)[0]; QVF.set(h, v ? path.basename(v.name) : ''); } }));
    // fichiers supprimés à la main (explorateur Windows) : retirés de la liste (et de l'index, pour ceux gardés par l'appli)
    const gone = Object.keys(o).filter(h => !c.get(h) && (o[h].qbt ? qp[h] === -1 || (qOk && qp[h] == null) : o[h].name && !fs.existsSync(path.join(o[h].dir || DIR, o[h].name))));
    if (gone.length) { gone.forEach(h => delete o[h]); idxWrite(o); }
    /* qBittorrent fermé : dernière part et taille connues gardées (avant : tout à 0 %) ; retenues à chaque réponse de sa part */
    if (qOk) { let ch = false; qh.forEach(h => { const p = qp[h], z = (qx[h] || {}).size || 0; if (p == null || p < 0 || !o[h]) return;
      if (Math.abs((o[h].lp || 0) - p) >= 0.005 || (z && o[h].lz !== z)) { o[h].lp = Math.round(p * 1000) / 1000; if (z) o[h].lz = z; ch = true; } }); if (ch) idxWrite(o); }
    let HN = {}; try { HN = RG.hints() || {}; } catch (e) {}
    const out = Object.entries(o).map(([id, e]) => {
      let pct = 0;
      const t = c.get(id); if (t && t.ready) pct = t.progress || 0;
      else if (e.qbt && qp[id] != null) pct = qp[id];
      else if (e.qbt && !qOk && e.lp != null) pct = e.lp;   // qBittorrent fermé : dernière part connue
      else if (e.bf && e.np) { const b = Buffer.from(e.bf, 'base64'); let n = 0; for (let i = 0; i < e.np; i++) if (b[i >> 3] & (128 >> (i & 7))) n++; pct = n / e.np; }
      // état pour la fenêtre Téléchargements : lecture, arrière-plan, en pause (une lecture passe avant), VPN coupé, qBittorrent
      const st = t && t.ready ? (blocked ? 'vpn' : playing(t) ? 'play' : t._upause ? 'paused' : t._held ? 'held' : t._bg ? 'bg' : 'open') : e.qbt && !qOk && (e.lp || 0) < 0.999 ? 'qoff' : e.qbt ? (qs[id] && (qp[id] || 0) < 0.999 ? 'paused' : 'qbt') : e.up ? 'paused' : e.bg ? 'wait' : 'kept';
      const hn = HN[id] || {};   // fiche du film ou de la série (titre montré à la place du nom du fichier)
      // qk : état lu dans qBittorrent (faux : qBittorrent n'a pas répondu à temps, état provisoire)
      // vf : nom du fichier vidéo (numéro d'épisode quand le nom du torrent ne le dit pas) ; nom et taille de qBittorrent au besoin
      const mf = t && t.ready ? mainFile(t) : null;
      return { id, name: e.name || (qx[id] || {}).name || '', vf: (mf && mf.name) || QVF.get(id) || (e.qbt && (qx[id] || {}).name !== e.name ? (qx[id] || {}).name || '' : ''), title: hn.title || '', year: hn.year || 0, kind: hn.kind || '', tmdb: hn.tmdb || 0, size: e.size || (qx[id] || {}).size || e.lz || 0, at: e.at || 0, pct, qbt: !!e.qbt, qk: !e.qbt || qOk, ready: !!(t && t.ready), st, down: t && t.ready && !blocked ? t.downloadSpeed || 0 : (qx[id] || {}).down || 0, peers: t && t.ready ? t.numPeers : (qx[id] || {}).peers || 0, eta: (qx[id] || {}).eta || 0, stalled: !!(qx[id] || {}).stalled };
    }).sort((a, b) => b.at - a.at);
    json(out); })().catch(e => json({ error: e.message }, 500)); return true;
  }
  /* Pause / reprise d'un téléchargement (fenêtre Téléchargements) : dans l'appli (retenue, même après un redémarrage) ou
     dans qBittorrent (stop/start, ou pause/resume selon sa version) */
  /* Ouvrir le dossier d'un téléchargement (fenêtre Téléchargements) : l'Explorateur Windows, fichier sélectionné */
  if (u.pathname === '/torrent/reveal' && req.method === 'POST') {
    const o0 = String(req.headers.origin || '');
    if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { json({ error: 'refusé' }, 403); return true; }
    (async () => {
      const h = String(u.searchParams.get('id') || '').toLowerCase(); if (!/^[0-9a-f]{40}$/.test(h)) return json({ error: 'id' }, 400);
      const e = idxRead()[h]; if (!e) return json({ error: 'inconnu' }, 404);
      let p = '';
      if (e.qbt && await qbtUp(QBT)) { const l = await qbt('/api/v2/torrents/info?hashes=' + h).catch(() => null); const x = Array.isArray(l) && l[0]; if (x) p = x.content_path || (x.save_path && e.name ? path.join(x.save_path, e.name) : x.save_path || ''); }
      if (!p && e.name) p = path.join(e.dir || DIR, e.name);
      if (!p) return json({ error: 'dossier inconnu' }, 404);
      const ex = fs.existsSync(p), dir = ex ? '' : path.dirname(p);
      if (!ex && !fs.existsSync(dir)) return json({ error: 'dossier introuvable' }, 404);
      require('child_process').spawn('explorer.exe', ex ? ['/select,', p] : [dir], { detached: true, stdio: 'ignore', windowsVerbatimArguments: false }).unref();
      json({ ok: true });
    })().catch(er => json({ error: er.message }, 500)); return true;
  }
  if (u.pathname === '/torrent/pause' && req.method === 'POST') {
    const o0 = String(req.headers.origin || '');
    if (o0 && !/^https?:\/\/((www|tv\.lecteur)\.)?franceinfoplanning\.com(:\d+)?$/.test(o0)) { json({ error: 'refusé' }, 403); return true; }
    (async () => {
      const h = String(u.searchParams.get('id') || '').toLowerCase(), on = u.searchParams.get('on') === '1'; if (!/^[0-9a-f]{40}$/.test(h)) return json({ error: 'id' }, 400);
      const o = idxRead(), e = o[h], t = c.get(h);
      if (t) { t._upause = on; idxTouch(t, { up: on ? 1 : 0, bg: t._bg ? 1 : undefined }); if (!on && t._held && !blocked) { t._held = false; try { t.resume(); } catch (er) {} if (t._bg) bgSelect(t); } bgKick(); }
      // dans qBittorrent (aussi quand l'appli l'a encore ouvert : film lu puis passé à qBittorrent)
      if (e && e.qbt) { if (!(await qbtUp(QBT))) return json({ error: 'qBittorrent ne répond pas' }); const b = () => new URLSearchParams({ hashes: h });
        let ok = true; await qbt('/api/v2/torrents/' + (on ? 'stop' : 'start'), { method: 'POST', body: b() }).catch(() => qbt('/api/v2/torrents/' + (on ? 'pause' : 'resume'), { method: 'POST', body: b() })).catch(() => { ok = false; }); QL.at = 0;
        if (!ok) return json({ error: 'qBittorrent a refusé' }); }
      else if (e && !t) { if (on) e.up = 1; else delete e.up; idxWrite(o); }
      json({ ok: true });
    })().catch(er => json({ error: er.message }, 500));
    return true;
  }
  /* Tous les torrents de qBittorrent (aussi ceux ajoutés par Radarr ou à la main) : pour que la corbeille d'une affiche
     retrouve le film par son nom de fichier, même s'il n'a pas été téléchargé par l'appli */
  if (u.pathname === '/torrent/qbtall') { (async () => {
    if (!(await qbtUp(QBT))) return json([]);
    const l = await qbt('/api/v2/torrents/info').catch(() => null);
    json((Array.isArray(l) ? l : []).map(x => ({ id: String(x.hash || '').toLowerCase(), name: x.name || '', size: x.size || x.total_size || 0, cat: x.category || '' })).filter(x => /^[0-9a-f]{40}$/.test(x.id)));
  })().catch(e => json({ error: e.message }, 500)); return true; }
  /* Télécharger un épisode (ep = { s, n }) ou tout le torrent (saison) pour le garder, sans le regarder (menu Épisodes) :
     ouvert dans l'appli → demandé tout de suite et gardé par qBittorrent à la fin ; déjà dans qBittorrent → ses fichiers repassent
     en « télécharger » ; sinon → confié à qBittorrent avec seulement ces fichiers. Corps JSON { src, h, ep, cat }. */
  if (u.pathname === '/torrent/keep' && req.method === 'POST') {
    const parts = []; req.on('data', b => parts.push(b));
    req.on('end', async () => {
      try {
        const o = JSON.parse(Buffer.concat(parts).toString() || '{}'), ep = o.ep && +o.ep.n ? { s: +o.ep.s, n: +o.ep.n } : null;
        if (blocked) throw new Error(VPN_MSG);
        if (DISK.low) throw new Error('Disque presque plein (moins de 20 Go libres) : libérez de la place pour télécharger');
        const pick = names => names.map((nm, i) => [i, nm]).filter(([, nm]) => VID(nm) && (!ep || epRe(ep).some(r => r.test(path.basename(nm))))).map(([i]) => i);
        let h = /^[0-9a-f]{40}$/i.test(o.h || '') ? o.h.toLowerCase() : '';
        const hint = o.tmdb || o.title ? { kind: o.cat === 'series' ? 'series' : 'movie', tmdb: +o.tmdb || 0, title: o.title || '', orig: o.orig || '', year: +o.year || 0 } : null;
        let src = null;
        if (!h) { src = await fromBody(String(o.src || '')); h = typeof src === 'string' ? btih(src) : bufHash(src); }
        const t = h && c.get(h);
        if (t && t.ready) {
          const ids = pick(t.files.map(f => f.path)); if (!ids.length) throw new Error('épisode introuvable dans ce torrent');
          // ouvert dans l'appli (en lecture) : noté seulement ; téléchargé par qBittorrent à la fin de la lecture (l'appli ne
          // télécharge pas en plus de la lecture : processeur et disque épargnés)
          t._watched = t._watched || new Set(); ids.forEach(i => t._watched.add(i));
          if (hint) RG.hintSave(h, hint); return json({ ok: true, h, where: 'app' });
        }
        const q = h && await qbtHas(h).catch(() => null);
        if (q) {
          const all = q.files.map((f, i) => [f.index != null ? f.index : i, f.name]), ids = pick(all.map(x => x[1])).map(k => all[k][0]);
          if (!ids.length) throw new Error('épisode introuvable dans ce torrent');
          await qbt('/api/v2/torrents/filePrio', { method: 'POST', body: form({ hash: h, id: ids.join('|'), priority: '1' }) });
          await qbt('/api/v2/torrents/start', { method: 'POST', body: form({ hashes: h }) }).catch(() => qbt('/api/v2/torrents/resume', { method: 'POST', body: form({ hashes: h }) }).catch(() => {}));
          if (hint) RG.hintSave(h, hint); return json({ ok: true, h, where: 'qbt' });
        }
        if (!src) src = await fromBody(String(o.src || ''));
        let buf = typeof src === 'string' ? null : src;
        try { if (!buf) buf = cleanTorrent(fs.readFileSync(path.join(META, h + '.torrent'))); } catch (e) {}
        await qbtEnsure(QBT);
        const fd = new FormData();
        // lien magnet sans tracker : trackers publics ajoutés (comme pour la lecture) ; sinon ceux du torrent, seuls
        if (buf) fd.append('torrents', new Blob([buf], { type: 'application/x-bittorrent' }), h + '.torrent');
        else fd.append('urls', /[?&]tr=/i.test(src) ? src : src + TRACKERS.map(x => '&tr=' + encodeURIComponent(x)).join(''));
        fd.append('savepath', await dlDir()); fd.append('category', o.cat || ''); fd.append('tags', 'lecteur');
        fd.append('autoTMM', 'false'); fd.append('contentLayout', 'Original'); fd.append('useDownloadPath', 'false');
  fd.append('sequentialDownload', 'true'); fd.append('firstLastPiecePrio', 'true');   // dans l'ordre de lecture, début et fin d'abord (index des MKV) : lisible pendant le téléchargement
        if (ep) fd.append('stopped', 'true'), fd.append('paused', 'true');     // rien avant d'avoir écarté les autres épisodes
        await qbt('/api/v2/torrents/add', { method: 'POST', body: fd, timeout: 30000 });
        if (ep) (async () => {                                  // description reçue (lien magnet : quelques secondes) → autres épisodes écartés
          for (let k = 0; k < 120; k++) {
            const l = await qbt('/api/v2/torrents/files?hash=' + h).catch(() => null);
            if (Array.isArray(l) && l.length) {
              const all = l.map((f, i) => [f.index != null ? f.index : i, f.name]), keep = new Set(pick(all.map(x => x[1])).map(k2 => all[k2][0]));
              const off = all.filter(([i, nm]) => VID(nm) && !keep.has(i)).map(([i]) => i);
              if (off.length) await qbt('/api/v2/torrents/filePrio', { method: 'POST', body: form({ hash: h, id: off.join('|'), priority: '0' }) }).catch(() => {});
              await qbt('/api/v2/torrents/start', { method: 'POST', body: form({ hashes: h }) }).catch(() => qbt('/api/v2/torrents/resume', { method: 'POST', body: form({ hashes: h }) }).catch(() => {}));
              return;
            }
            await pause(1000);
          }
        })().catch(() => {});
        const ix = idxRead(); ix[h] = Object.assign(ix[h] || {}, { name: ix[h] && ix[h].name || '', at: Date.now(), qbt: 1, cat: o.cat || '' }); idxWrite(ix);
        if (hint) RG.hintSave(h, hint); json({ ok: true, h, where: 'qbt-new' });
      } catch (e) { json({ error: e.message || String(e) }, 502); }
    });
    return true;
  }
  // avancement de chaque fichier de ces torrents (fiche d'une série, menu Épisodes) : ouverts dans l'appli, sinon qBittorrent
  if (u.pathname === '/torrent/have') { (async () => {
    const ids = (u.searchParams.get('ids') || '').toLowerCase().split(',').filter(h => /^[0-9a-f]{40}$/.test(h)).slice(0, 50), out = {};
    // q : titres de la série (« titre|titre original ») ; torrents dont le nom commence par l'un d'eux, gardés par l'appli ou
    // dans qBittorrent (lancés depuis l'autre appli, par Sonarr, par Télécharger…)
    const nrm = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    const qs = (u.searchParams.get('q') || '').split('|').map(nrm).filter(x => x.length >= 2);
    /* nom du torrent ramené au titre (avant « S01 », « S01E02 », l'année…) : « Paul.S01E03 » trouvé pour « Paul, la série »,
       et l'inverse ; titre court (moins de 4 lettres) : nom exact seulement */
    const core = n => n.split(/ (?:s\d{1,2}(?:e\d{1,3})?|saison \d+|season \d+|(?:19|20)\d{2}|\d{1,2}x\d{2,3}|integrale|complete)\b/)[0].trim();
    const hit = name => { const n = nrm(name), c0 = core(n); return qs.some(q => n === q || n.startsWith(q + ' ') || (c0.length >= 4 && (c0 === q || q.startsWith(c0 + ' ')) && c0 !== n)); };
    let up = null; const qUp = async () => up == null ? (up = await qbtUp(QBT)) : up;
    if (qs.length) {
      Object.entries(idxRead()).forEach(([h, e]) => { if (!ids.includes(h) && e.name && hit(e.name)) ids.push(h); });
      (c.torrents || []).forEach(t => { if (t.name && !ids.includes(t.infoHash) && hit(t.name)) ids.push(t.infoHash); });
      if (await qUp()) { const l = await qbtList(); (Array.isArray(l) ? l : []).forEach(t => { if (t.hash && !ids.includes(t.hash) && hit(t.name)) ids.push(t.hash); }); }
    }
    if (ids.some(h => !c.get(h))) await qUp();
    for (const h of ids) {
      const t = c.get(h);
      if (t && t.ready) { out[h] = t.files.map((f, i) => ({ i, name: f.name, size: f.length, p: f.progress })); continue; }
      const l = up ? await qbt('/api/v2/torrents/files?hash=' + h).catch(() => null) : null;
      if (Array.isArray(l) && l.length) { out[h] = l.map((f, i) => ({ i: f.index != null ? f.index : i, name: path.basename(f.name), size: f.size, p: f.progress })); continue; }
      const k = keptFiles(h); if (k) out[h] = k;
    }
    json(out); })().catch(e => json({ error: e.message }, 500)); return true;
  }
  /* état du téléchargement d'un torrent (fiche d'un film) : part reçue, vitesse, temps restant, en pause ; dans l'appli
     (lecture en cours) ou dans qBittorrent */
  if (u.pathname === '/torrent/qinfo') { (async () => {
    const h = String(u.searchParams.get('h') || '').toLowerCase(); if (!/^[0-9a-f]{40}$/.test(h)) return json({ error: 'h' }, 400);
    const t = c.get(h);
    if (t && t.ready) return json({ where: 'app', p: t.progress || 0, dl: t.downloadSpeed || 0, eta: t.timeRemaining ? Math.round(t.timeRemaining / 1000) : -1, size: t.length || 0, peers: t.numPeers || 0 });
    if (!(await qbtUp(QBT))) return json({ where: '' });
    const l = await qbt('/api/v2/torrents/info?hashes=' + h).catch(() => null), x = Array.isArray(l) && l[0];
    if (!x) return json({ where: '' });
    json({ where: 'qbt', p: x.progress || 0, dl: x.dlspeed || 0, eta: x.eta >= 8640000 ? -1 : x.eta, size: x.size || 0, state: x.state || '', peers: x.num_seeds || 0 });
  })().catch(e => json({ error: e.message }, 500)); return true; }
  // films arrivés récemment d'après Radarr (voir ranger.js), même téléchargés sans l'appli
  if (u.pathname === '/torrent/arrseries') { RG.recentSeries().then(l => json(l || []), e => json({ error: e.message }, 502)); return true; }
  if (u.pathname === '/torrent/arrfilms') { RG.recentMovies().then(l => json(l || []), e => json({ error: e.message }, 502)); return true; }
  if (u.pathname === '/torrent/disk') { diskTick().catch(() => {}).then(() => json({ free: DISK.free, total: DISK.total, low: DISK.low, min: DISK_MIN, paused: DISK.qp.length })); return true; }
  if (u.pathname === '/torrent/ping') { let v = ''; try { v = require('./package.json').version; } catch (e) {} json({ ok: true, v, busy: busy() }); return true; }   // réveil du module (surveillance, rangement)
  // rangement tout de suite (Paramètres) : compte rendu par torrent
  if (u.pathname === '/torrent/ranger') { RG.rangeAll().then(r => json({ ok: true, r }), e => json({ error: e.message }, 502)); return true; }
  if (u.pathname === '/torrent/prefetch') {
    const id = (u.searchParams.get('id') || '').toLowerCase(), fi = +u.searchParams.get('f'), q = !c.get(id) && QB.get(id);
    // épisode en cours lu depuis le disque, suivant pas fini : le torrent est repris dès maintenant pour en préparer le début
    if (q) { QSTR.prefetch(id, fi).then(j => json(j), e => json({ ok: false, error: e.message })); return true; }
    const t = c.get(id), f = t && t.ready ? t.files[fi] : null;
    /* only=1 : torrent ouvert juste pour préparer l'épisode suivant (torrent à un épisode, voir la page) : seul son début est
       demandé, pas tout l'épisode (la connexion reste à celui qu'on regarde), et il n'est pas mis en pause par la lecture en
       cours (bgKick) pendant 20 min */
    if (t && f && u.searchParams.get('only') === '1' && t._playing == null && !playing(t)) {
      try { t.files.forEach(x => x.deselect()); } catch (e) {}
      t._pre = Date.now(); if (t._held) { t._held = false; try { t.resume(); } catch (e) {} }
      RG.log('épisode suivant préparé (début) : ' + t.name);
    }
    json({ ok: prefetch(t, f) }); return true;
  }
  if (u.pathname === '/torrent/info') {
    const t = c.get(u.searchParams.get('id') || ''), q0 = !t && QB.get(u.searchParams.get('id') || '');
    if (q0) { if (q0.done) { json(Object.assign({}, q0.info, { fprog: 1, fsize: 0, qbt: true })); return true; }
      QSTR.info(q0.h, u.searchParams.get('f') != null ? +u.searchParams.get('f') : null, +u.searchParams.get('at') || 0).then(o => o ? json(o) : json({ error: 'torrent fermé' }, 404), e => json({ error: e.message }, 500)); return true; }
    if (!t) { json({ error: 'torrent fermé' }, 404); return true; }
    const o = info(t), fi = u.searchParams.get('f');
    // fresque du fichier lu (comme la barre des morceaux de qBittorrent) : part reçue de chaque tranche, en 0 à 9, 200 tranches
    const f = fi != null && t.ready ? t.files[+fi] : null;
    if (f && f._endPiece >= f._startPiece) {
      const a = f._startPiece, n = f._endPiece - a + 1, W = Math.min(200, n); let map = '';
      for (let k = 0; k < W; k++) { const p0 = a + Math.floor(k * n / W), p1 = a + Math.floor((k + 1) * n / W); let got = 0; for (let i = p0; i < Math.max(p1, p0 + 1); i++) if (t.bitfield.get(i)) got++; map += Math.round(9 * got / Math.max(1, p1 - p0)); }
      o.map = map; o.fprog = f.progress; o.fsize = f.length;
      // part prête juste après l'endroit demandé (fraction du fichier) : barre d'attente de la page
      const at = Math.max(0, Math.min(1, +u.searchParams.get('at') || 0)), ah = aheadBytes(t, f, at * f.length); o.ahead = ah === Infinity ? f.length : ah;
      /* passage que le lecteur attend vraiment (index en fin de fichier, reprise plus loin) : la demande ouverte sans octets
         depuis 3 s et plus — dit tel quel par la page, au lieu d'une part calculée au mauvais endroit */
      let w = null; for (const r of RD) if (r.t === t && r.f === f && Date.now() - r.at >= 3000 && !t.bitfield.get(Math.floor((f.offset + r.pos) / t.pieceLength)) && (!w || r.at < w.at)) w = r;
      if (w) o.wait = { p: w.pos / f.length, s: Math.round((Date.now() - w.at) / 1000) };
    }
    json(o); return true;
  }
  // fin de lecture : confié à qBittorrent s'il a bien commencé (fini et partagé par lui), sinon fermé (fichiers gardés une semaine)
  if (u.pathname === '/torrent/stop') {
    /* fin de lecture : commencé (5 % et plus) → fini en arrière-plan puis confié à qBittorrent ; simple aperçu → fermé (fichiers
       gardés une semaine) */
    const t = c.get(u.searchParams.get('id') || '');
    if (t) { t._playing = null; t._lastRead = 0;
      if (t._bg || worth(t)) { t._bg = true; bgSelect(t); idxTouch(t, { bg: 1, w: [...(t._watched || [])] }); setTimeout(bgKick, 500); }
      else { idxTouch(t); t.destroy({ destroyStore: false }); setTimeout(bgKick, 500); } }
    json({ ok: true }); return true;
  }
  const m = /^\/torrent\/file\/([0-9a-f]{40})\/(\d+)\//i.exec(u.pathname);
  if (m) {
    const h = m[1].toLowerCase(), i = +m[2], q = !c.get(h) && QB.get(h);
    if (q) { (async () => {
      await qFiles(q); const qf = qFile(q, i);
      if (qf && qf.progress >= 1) return sendFile(null, diskFile(q, i), req, res);   // déjà là : depuis le disque
      QSTR.serve(h, i, req, res);                       // qBittorrent le télécharge : lu pendant qu'il arrive
    })().catch(() => { if (!res.headersSent) { res.statusCode = 404; res.end(); } }); return true; }
    const t = c.get(h); if (!t || !t.files[i]) { res.statusCode = 404; res.end(); return true; }
    wtServe(t, i, req, res); return true;
  }
  res.statusCode = 404; res.end(); return true;
};
module.exports.finish = finish;
module.exports.busy = busy;
function wtServe(t, i, req, res) {
  const f = t.files[i];
  // fichier lu : c'est lui qui est demandé aux pairs (et plus le précédent, pour un épisode suivant)
  if (!t._idxAt || Date.now() - t._idxAt > 3600e3) { t._idxAt = Date.now(); idxTouch(t); }   // dernière lecture
  (t._watched || (t._watched = new Set())).add(i);       // vidéo regardée : gardée par qBittorrent
  if (t._playing !== i) { const p = t._playing != null ? t.files[t._playing] : mainFile(t); if (p && p !== f && !(t._bg && t._watched.has(t.files.indexOf(p)))) p.deselect(); f.select(); t._playing = i; }
  t._lastRead = Date.now(); res.on('close', () => { t._lastRead = Date.now(); });
  if (t._upause) { t._upause = false; idxTouch(t, { up: 0 }); }   // lu : la pause choisie est levée
  if (t._held) { t._held = false; try { t.resume(); } catch (e) {} }
  bgKick();
  sendFile(t, f, req, res);
}
