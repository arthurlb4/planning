// Processus du client torrent (lancé par remux.js, en priorité basse) : sert /torrent/… sur un port local et l'annonce au
// processus principal.
/* Appli fermée : ce processus reste ouvert tant qu'un téléchargement commencé n'est pas fini (torrent.js), puis le confie à
   qBittorrent et s'arrête. Une appli relancée entre-temps le retrouve (.proc.json : numéro et port) au lieu d'en démarrer un
   second sur les mêmes fichiers. Rien ne se télécharge sans VPN (vérifié par torrent.js). */
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
// appli fermée : le canal d'erreurs vers elle est coupé ; y écrire ne doit pas faire tomber le processus (avertissements…)
process.stderr.on('error', () => {}); process.stdout.on('error', () => {});
/* Erreur non rattrapée : notée au journal (ranger.log) ; une promesse rejetée ne fait plus tomber le processus (les
   téléchargements continuent), une vraie panne l'arrête après l'avoir notée (l'appli en relance un) */
const plog = m => { try { require('./ranger').log(m); } catch (e) {} };
process.on('unhandledRejection', e => plog('moteur torrent, erreur ignorée : ' + ((e && (e.stack || e.message)) || e).toString().slice(0, 400)));
process.on('uncaughtException', e => { const m = 'moteur torrent, panne : ' + ((e && (e.stack || e.message)) || e).toString().slice(0, 600); plog(m); try { process.stderr.write(m + '\n'); } catch (er) {} process.exit(1); });
// chargement du moteur (webtorrent…) : une erreur ici est notée au journal et écrite pour l'appli (sortie d'erreur)
let handle;
try { handle = require('./torrent'); }
catch (e) { const m = 'moteur torrent, erreur au chargement : ' + ((e && (e.stack || e.message)) || e).toString().slice(0, 800); plog(m); try { process.stderr.write(m + '\n'); } catch (er) {} process.exit(1); }
const LOCK = path.join(os.tmpdir(), 'lecteur-iptv-torrents', '.proc.json');
let lastReq = Date.now(), alone = false;
const srv = http.createServer((req, res) => {
  lastReq = Date.now();
  const u = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Access-Control-Allow-Origin', '*');
  /* « Arrêter les téléchargements » (icône près de l'horloge, appli fermée) : arrêt du processus ; les films commencés sont
     notés pour reprendre au prochain lancement (torrent.js, à la sortie). Seulement sans page web (pas d'en-tête Origin). */
  if (u.pathname === '/torrent/quit' && req.method === 'POST' && !req.headers.origin) { res.end('{"ok":true}'); setTimeout(bye, 300); return; }
  if (!handle(req, res, u)) { res.statusCode = 404; res.end(); }
});
srv.listen(0, '127.0.0.1', () => {
  const port = srv.address().port;
  try { fs.mkdirSync(path.dirname(LOCK), { recursive: true }); fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, port })); } catch (e) {}
  if (process.send) process.send({ port });
});
const bye = () => { try { const o = JSON.parse(fs.readFileSync(LOCK, 'utf8')); if (o.pid === process.pid) fs.rmSync(LOCK, { force: true }); } catch (e) {} process.exit(0); };
// appli fermée : téléchargements commencés gardés (repris en arrière-plan), puis arrêt quand il n'y a plus rien à faire
process.on('disconnect', () => { alone = true; Promise.resolve(handle.finish && handle.finish()).catch(() => {}); });
setInterval(() => {
  if (!alone) return;
  // appli relancée et qui l'utilise (elle l'interroge régulièrement) : on reste ; sinon arrêt une fois les téléchargements finis
  const idle = Date.now() - lastReq > 3 * 60e3;
  if (idle && !(handle.busy && handle.busy())) bye();
}, 30e3);
// au plus 24 h seul (sécurité)
setInterval(() => { if (alone && Date.now() - lastReq > 24 * 3600e3) bye(); }, 3600e3);
