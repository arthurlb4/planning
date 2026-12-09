// Cloudflare Worker: planning-gcal v3
// Auth + Calendar + Data sync + Admin + Cycles

const CLIENT_ID = '669191513748-a40uvl9k46kqsmjatpqokhnhgvrc7mdt.apps.googleusercontent.com';
const ALLOWED_ORIGIN = 'https://arthurlb4.github.io';
// Adresses d'où l'app peut appeler le serveur : l'ancienne (GitHub Pages) et le domaine de l'app
const ALLOWED_ORIGINS = [ALLOWED_ORIGIN, 'https://franceinfoplanning.com', 'https://www.franceinfoplanning.com',
  'http://franceinfoplanning.com', 'http://www.franceinfoplanning.com', // http : le temps que le certificat HTTPS soit prêt
  'http://tv.lecteur.franceinfoplanning.com', 'http://tv.lecteur.franceinfoplanning.com:8080', 'http://tv.lecteur.franceinfoplanning.com:8880'];
  // lecteur IPTV en http seulement (voir iptvHttpPage) ; ports 8080 / 8880 : Chrome ne tente jamais le https sur un autre port que 80
/* Adresse du lecteur IPTV volontairement sans https : sous-adresse à deux niveaux, que le certificat gratuit de Cloudflare ne
   couvre pas. Chrome y tente le https, échoue, et reste en http : la page peut alors lire les chaînes en http (bloquées sur
   une page https). Sert la même page que https://franceinfoplanning.com/iptv/ (copie prise à chaque visite). */
const HTTP_HOST = 'tv.lecteur.franceinfoplanning.com';
async function iptvHttpPage(url) {
  const rest = url.pathname.replace(/^\/(iptv\/?)?/, '');
  const r = await fetch('https://franceinfoplanning.com/iptv/' + rest + url.search, { cf: { cacheTtl: 0 } });
  const h = new Headers(); ['content-type', 'last-modified', 'etag'].forEach(k => { const v = r.headers.get(k); if (v) h.set(k, v); });
  h.set('Cache-Control', 'no-cache');
  return new Response(r.body, { status: r.status, headers: h });
}
// Adresse de l'app (liens des mails, retour de Google) : celle d'où vient la demande
// Adresses de retour Google acceptées (celle enregistrée chez Google sert aussi depuis franceinfoplanning.com)
const OAUTH_RU = ['https://arthurlb4.github.io/planning/app/', 'https://franceinfoplanning.com/app/', 'https://www.franceinfoplanning.com/app/'];
function appBase(request) {
  var o = request.headers.get('Origin') || '';
  return ALLOWED_ORIGINS.indexOf(o) > 0 ? o + '/' : 'https://arthurlb4.github.io/planning/';
}
const ADMIN_PASSWORD_HASH_KEY = 'admin:password_hash'; // stored in KV

const cors = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Content-Type': 'application/json',
};

// Noms saisis par les utilisateurs : affichés chez les autres (vue semaine, admin) → sans caractères HTML, longueur limitée
function cleanName(v) { return String(v == null ? '' : v).replace(/[<>"'&`]/g, '').trim().slice(0, 60); }

function resp(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: cors });
}

async function sha256(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(function(b){ return b.toString(16).padStart(2,'0'); }).join('');
}

// Mots de passe utilisateurs : PBKDF2-SHA256 salé, format "pbkdf2$<itérations>$<sel hex>$<hash hex>".
// Les anciens hash (sha256(mot de passe + userId)) restent acceptés et sont convertis à la connexion.
const PBKDF2_ITER = 100000; // maximum supporté par Cloudflare Workers

function toHex(buf) {
  return Array.from(new Uint8Array(buf)).map(function(b){ return b.toString(16).padStart(2,'0'); }).join('');
}

async function pbkdf2(password, saltHex, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map(function(h){ return parseInt(h, 16); }));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: iter }, key, 256);
  return toHex(bits);
}

async function hashPassword(password) {
  const salt = randToken(16);
  return 'pbkdf2$' + PBKDF2_ITER + '$' + salt + '$' + await pbkdf2(password, salt, PBKDF2_ITER);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Renvoie { ok, legacy } — legacy = ancien format à convertir
async function verifyPassword(password, userId, stored) {
  if (typeof stored === 'string' && stored.startsWith('pbkdf2$')) {
    var parts = stored.split('$');
    return { ok: safeEqual(await pbkdf2(password, parts[2], parseInt(parts[1])), parts[3]), legacy: false };
  }
  return { ok: safeEqual(await sha256(password + userId), stored), legacy: true };
}

// Vérifie le code envoyé à l'inscription : true, ou le message d'erreur
async function checkRegCode(env, email, code) {
  var e = String(email || '').trim().toLowerCase(), k = 'regcode:' + e;
  var rec = await env.PLANNING_DB.get(k, { type: 'json' });
  if (!rec) return 'Code expiré : demandez-en un nouveau';
  if (rec.tries >= 5) return 'Trop d’essais : demandez un nouveau code';
  if (await sha256(e + ':' + String(code || '').trim()) === rec.h) return true;
  rec.tries++;
  await env.PLANNING_DB.put(k, JSON.stringify(rec), { expirationTtl: 600 });
  return 'Code incorrect';
}

function randToken(len) {
  const arr = new Uint8Array(len || 32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(function(b){ return b.toString(16).padStart(2,'0'); }).join('');
}

function getMondayKey(ts) {
  var d = new Date(ts || Date.now());
  var day = d.getUTCDay();
  var diff = day === 0 ? -6 : 1 - day;
  var mon = new Date(d.getTime() + diff * 86400000);
  return mon.toISOString().slice(0, 10);
}

async function verifySession(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace('Bearer ', '').trim();
  if (!token) return null;
  const session = await env.PLANNING_DB.get('session:' + token, { type: 'json' });
  if (!session) return null;
  if (session.expires < Date.now()) { await env.PLANNING_DB.delete('session:' + token); return null; }
  // Session glissante : prolongée de 30 jours quand il en reste moins de 7 (≈ 1 écriture par mois et par utilisateur)
  if (session.expires - Date.now() < 7 * 24 * 60 * 60 * 1000) {
    session.expires = Date.now() + 30 * 24 * 60 * 60 * 1000;
    try { await env.PLANNING_DB.put('session:' + token, JSON.stringify(session), { expirationTtl: 30 * 24 * 60 * 60 }); } catch (e) { /* quota : on réessaiera à la prochaine requête */ }
  }
  return session;
}

async function verifyAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace('Bearer ', '').trim();
  if (!token) return false;
  const session = await env.PLANNING_DB.get('admin_session:' + token, { type: 'json' });
  if (!session) return false;
  if (session.expires < Date.now()) { await env.PLANNING_DB.delete('admin_session:' + token); return false; }
  return true;
}

// Équipes d'un compte à une date (tous ses profils ; changement d'équipe « à partir de » dans lineHistory)
async function userPoolsAt(env, user, date) {
  var out = [];
  for (var pid of Object.keys(user.profiles || {})) {
    var d = await env.PLANNING_DB.get('data:' + user.userId + ':' + pid, { type: 'json' });
    var pr = (d && d.profile) || {}, p = pr.pool || 'antenne', h = Array.isArray(pr.lineHistory) ? pr.lineHistory : [];
    if (h.some(function (x) { return x && x.pool; })) {
      p = pr.origPool || 'antenne';
      h.slice().sort(function (a, b) { return a.from < b.from ? -1 : 1; }).forEach(function (x) { if (x && x.pool && x.from <= date) p = x.pool; });
    }
    if (out.indexOf(p) < 0) out.push(p);
  }
  return out.length ? out : ['antenne'];
}

// Met à jour uniquement les jetons Google du profil, sur une relecture fraîche :
// ne jamais réécrire tout le profil avec une copie lue plus tôt (écraserait les modifs envoyées entre-temps)
async function saveGTokens(env, userId, profileId, tokens) {
  var key = 'data:' + userId + ':' + profileId;
  var fresh = await env.PLANNING_DB.get(key, { type: 'json' });
  if (!fresh || !fresh.profile) return;
  fresh.profile.gcalTokens = Object.assign({}, fresh.profile.gcalTokens || {}, { access_token: tokens.access_token, expiry: tokens.expiry });
  await env.PLANNING_DB.put(key, JSON.stringify(fresh));
}

function googleErr(r) {
  var e = r && r.data && r.data.error;
  var msg = e && (e.message || e.error_description || (typeof e === 'string' ? e : '')) || (r && r.data && r.data.error_description) || '';
  return 'Google ' + (r && r.status || '') + (msg ? ' : ' + msg : '');
}

async function refreshGToken(refresh_token, env) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: refresh_token, client_id: CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token' }),
  });
  return res.json();
}

async function calApi(method, path, data, token, refresh_token, env) {
  const base = 'https://www.googleapis.com/calendar/v3';
  var opts = { method: method, headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' } };
  if (data) opts.body = JSON.stringify(data);
  var res = await fetch(base + path, opts);
  var newToken = null;
  if (res.status === 401 && refresh_token) {
    var r = await refreshGToken(refresh_token, env);
    if (r.access_token) {
      newToken = r.access_token;
      opts.headers['Authorization'] = 'Bearer ' + newToken;
      res = await fetch(base + path, opts);
    }
  }
  var text = await res.text();
  var json;
  try { json = JSON.parse(text); } catch(e) { json = { _raw: text }; }
  return { status: res.status, data: json, newToken: newToken };
}

// Send up to 50 ops in one multipart batch request to the Google Calendar Batch API.
// Returns { newToken, statuses[], ops409[] } where ops409 are create ops that got 409 (cancelled event).
async function gcalBatchRequest(ops, calId, token, refresh_token, env) {
  const boundary = 'gcalbatch' + Date.now().toString(36);
  const calBase = '/calendar/v3/calendars/' + encodeURIComponent(calId) + '/events';
  var body = '';
  for (var i = 0; i < ops.length; i++) {
    var op = ops[i];
    var evData = Object.assign({}, op.event, { id: op.googleEventId });
    var method, reqPath, reqBody;
    if (op.type === 'delete') {
      method = 'DELETE'; reqPath = calBase + '/' + op.googleEventId; reqBody = null;
    } else if (op.type === 'update') {
      method = 'PUT'; reqPath = calBase + '/' + op.googleEventId; reqBody = JSON.stringify(evData);
    } else {
      method = 'POST'; reqPath = calBase; reqBody = JSON.stringify(evData);
    }
    body += '--' + boundary + '\r\n';
    body += 'Content-Type: application/http\r\nContent-ID: op' + i + '\r\n\r\n';
    body += method + ' ' + reqPath + ' HTTP/1.1\r\n';
    if (reqBody) {
      body += 'Content-Type: application/json; charset=UTF-8\r\n\r\n' + reqBody + '\r\n';
    } else {
      body += '\r\n';
    }
  }
  body += '--' + boundary + '--';

  async function doFetch(tok) {
    return fetch('https://www.googleapis.com/batch/calendar/v3', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'multipart/mixed; boundary=' + boundary },
      body: body,
    });
  }

  var res = await doFetch(token);
  var newToken = null;
  if (res.status === 401 && refresh_token) {
    var rt = await refreshGToken(refresh_token, env);
    if (rt.access_token) { newToken = rt.access_token; res = await doFetch(newToken); }
  }
  if (res.status === 429) {
    await new Promise(function(r){ setTimeout(r, 5000); });
    res = await doFetch(newToken || token);
  }

  // Parse multipart response to extract individual statuses
  var respText = await res.text();
  var ctHeader = res.headers.get('content-type') || '';
  var bMatch = ctHeader.match(/boundary=([^\s;,]+)/);
  var statuses = [];
  var ops409 = [];
  if (bMatch) {
    var resBoundary = bMatch[1];
    var parts = respText.split('--' + resBoundary);
    for (var p = 1; p < parts.length; p++) {
      var part = parts[p];
      if (part.trim() === '--') break;
      var sm = part.match(/HTTP\/[\d.]+ (\d+)/);
      var pStatus = sm ? parseInt(sm[1]) : 0;
      statuses.push(pStatus);
      if (pStatus === 409 && ops[p - 1] && ops[p - 1].type === 'create') {
        ops409.push(ops[p - 1]);
      }
    }
  }
  return { newToken: newToken, statuses: statuses, ops409: ops409 };
}

// Process all ops using the batch API, splitting into groups of 50.
async function gcalBatchOps(ops, calId, token, refresh_token, env) {
  var currentToken = token;
  var failed = 0;
  var allOps409 = [];
  const BATCH = 50;
  for (var i = 0; i < ops.length; i += BATCH) {
    var batch = ops.slice(i, i + BATCH);
    try {
      var result = await gcalBatchRequest(batch, calId, currentToken, refresh_token, env);
      if (result.newToken) currentToken = result.newToken;
      for (var j = 0; j < result.statuses.length; j++) {
        var s = result.statuses[j];
        if (s >= 400 && s !== 404 && s !== 410 && s !== 409) failed++;
      }
      if (result.ops409 && result.ops409.length) allOps409 = allOps409.concat(result.ops409);
    } catch(e) { failed += batch.length; }
    if (i + BATCH < ops.length) await new Promise(function(r){ setTimeout(r, 300); });
  }
  // Retry 409 creates: the event exists as cancelled in Google — PATCH with status:confirmed to restore it
  const calEvPath = '/calendars/' + encodeURIComponent(calId) + '/events/';
  for (var k = 0; k < allOps409.length; k++) {
    var op409 = allOps409[k];
    try {
      var patchData = Object.assign({}, op409.event, { id: op409.googleEventId, status: 'confirmed' });
      var pr = await calApi('PATCH', calEvPath + op409.googleEventId, patchData, currentToken, refresh_token, env);
      if (pr.newToken) currentToken = pr.newToken;
      if (pr.status >= 400) failed++;
    } catch(e) { failed++; }
  }
  return { newToken: currentToken !== token ? currentToken : null, failed: failed };
}

// ============================================================
// NOTIFICATIONS PUSH (Web Push, RFC 8291 + VAPID RFC 8292)
// Les clés VAPID sont générées une seule fois et gardées dans KV (push:vapid).
// L'app envoie l'abonnement du téléphone et la liste des rappels à venir ;
// la tâche quotidienne (cron) envoie ceux dont la date est arrivée.
// ============================================================
function b64u(buf) {
  var b = new Uint8Array(buf), s = '';
  for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  var bin = atob(str), out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concatBytes() {
  var n = 0, i; for (i = 0; i < arguments.length; i++) n += arguments[i].length;
  var out = new Uint8Array(n), o = 0;
  for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
  return out;
}

async function getVapid(env) {
  var v = await env.PLANNING_DB.get('push:vapid', { type: 'json' });
  if (!v) {
    var kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    var pub = await crypto.subtle.exportKey('raw', kp.publicKey);
    var jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    v = { pub: b64u(pub), jwk: jwk };
    await env.PLANNING_DB.put('push:vapid', JSON.stringify(v));
  }
  return v;
}

async function hkdf(salt, ikm, info, len) {
  var key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, key, len * 8));
}

async function encryptPush(sub, payload) {
  var uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  var eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  var asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  var uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  var secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  var enc = new TextEncoder();
  var ikm = await hkdf(auth, secret, concatBytes(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  var salt = crypto.getRandomValues(new Uint8Array(16));
  var cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  var nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  var aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  var plain = concatBytes(enc.encode(payload), new Uint8Array([2]));
  var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));
  var rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concatBytes(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function vapidAuth(env, endpoint) {
  var v = await getVapid(env);
  var aud = new URL(endpoint).origin;
  var enc = new TextEncoder();
  var head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  var claims = b64u(enc.encode(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://arthurlb4.github.io/planning/' })));
  var key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  var sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims));
  return 'vapid t=' + head + '.' + claims + '.' + b64u(sig) + ', k=' + v.pub;
}

// Renvoie le code HTTP du service push (201 = envoyé ; 404/410 = abonnement mort)
async function sendPush(env, sub, msg) {
  var body = await encryptPush(sub, JSON.stringify(msg));
  var r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'Authorization': await vapidAuth(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'TTL': '86400', 'Urgency': 'normal' },
    body: body
  });
  return r.status;
}

function parisToday() {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function pushSendDue(env, userId, rec, today) {
  var due = [], changed = false;
  Object.keys(rec.alerts || {}).forEach(function(pid) {
    (rec.alerts[pid] || []).forEach(function(a) {
      // Rappel du jour (ou des 2 jours précédents si une exécution a été manquée), pas encore envoyé
      if (!a || !a.at || !a.tag || a.at > today || (rec.sent || {})[a.tag]) return;
      var d0 = new Date(today + 'T12:00:00Z'); d0.setUTCDate(d0.getUTCDate() - 2);
      if (a.at < d0.toISOString().slice(0, 10)) return;
      due.push(a);
    });
  });
  if (!due.length) return 0;
  if (!rec.sent) rec.sent = {};
  var alive = [];
  for (var sub of (rec.subs || [])) {
    var dead = false;
    for (var a of due) {
      try {
        var st = await sendPush(env, sub, { title: a.title, body: a.body, tag: a.tag, url: './' });
        if (st === 404 || st === 410) { dead = true; break; }
      } catch (e) {}
    }
    if (!dead) alive.push(sub); else changed = true;
  }
  due.forEach(function(a) { rec.sent[a.tag] = a.at; });
  // On oublie les rappels envoyés il y a plus de 90 jours
  var lim = new Date(today + 'T12:00:00Z'); lim.setUTCDate(lim.getUTCDate() - 90); lim = lim.toISOString().slice(0, 10);
  Object.keys(rec.sent).forEach(function(t) { if (rec.sent[t] < lim) delete rec.sent[t]; });
  rec.subs = alive;
  await env.PLANNING_DB.put('push:u:' + userId, JSON.stringify(rec));
  return due.length;
}

export default {
  // Réponse autorisée pour l'adresse qui appelle (ancienne ou nouvelle)
  async fetch(request, env, ctx) {
    var r = await handle(request, env, ctx), o = request.headers.get('Origin');
    if (o && ALLOWED_ORIGINS.indexOf(o) >= 0 && o !== ALLOWED_ORIGIN) {
      r = new Response(r.body, r); r.headers.set('Access-Control-Allow-Origin', o); r.headers.set('Vary', 'Origin');
    }
    return r;
  },

  // Tâche quotidienne : envoie les rappels d'expiration arrivés à échéance
  scheduled: (event, env, ctx) => scheduled(event, env, ctx),
};

// Version minimale de l'app : à relever lors d'un changement de données que les versions plus anciennes liraient mal.
// L'app envoie sa version (?av=v6.61) ; plus ancienne → 426, l'app se recharge sur la dernière version.
// Les versions d'avant ce mécanisme n'envoient rien et ne sont pas concernées.
var MIN_APP = '';
function _verNum(v) { return String(v || '').replace(/^v/, '').split('.').map(function (x) { return parseInt(x, 10) || 0; }); }
function _verLt(a, b) { var x = _verNum(a), y = _verNum(b); for (var i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); } return false; }

// Version d'un profil enregistré : empreinte du texte stocké (l'app la renvoie pour dire sur quelle version elle a travaillé)
function _rev(str) { var h = 5381; str = str || ''; for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + '.' + str.length; }

// Lecteur IPTV : récupère une liste M3U à la place du navigateur (serveurs qui refusent les navigateurs, adresses en http).
// Réservé aux pages du site, uniquement des listes M3U (pas un relais général), taille limitée.
var IPTV_MAX = 40 * 1024 * 1024;
var IPTV_UAS = ['VLC/3.0.21 LibVLC/3.0.21', 'IPTVSmartersPro', 'okhttp/4.12.0', 'Kodi/21.1 (Windows NT 10.0; Win64; x64) App_Bitness/64 Version/21.1-(21.1.0)-Git:20240804-0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', ''];
// Lecteur IPTV : synchronisation entre appareils (favoris, récentes, reprises, réglages, listes). Le document est rangé sous
// l'empreinte SHA-256 du code de synchro (calculée par l'appareil : le serveur ne voit jamais le code). Fusion faite par les appareils.
var SYNC_MAX = 400 * 1024;
async function iptvSync(request, env, url) {
  var h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  var out = function (d, s) { return new Response(JSON.stringify(d), { status: s || 200, headers: h }); };
  if (request.method === 'GET') {
    var k = url.searchParams.get('k') || '';
    if (!/^[a-f0-9]{64}$/.test(k)) return out({ error: 'clé invalide' }, 400);
    var doc = await env.PLANNING_DB.get('iptvsync:' + k);
    return new Response(doc || '{}', { status: 200, headers: h });
  }
  if (request.method === 'POST') {
    var txt = await request.text();
    if (txt.length > SYNC_MAX) return out({ error: 'trop volumineux' }, 413);
    var b; try { b = JSON.parse(txt); } catch (e) { return out({ error: 'JSON invalide' }, 400); }
    if (!b || !/^[a-f0-9]{64}$/.test(b.k || '') || !b.doc || typeof b.doc !== 'object') return out({ error: 'requête invalide' }, 400);
    // rien de changé depuis le dernier envoi : pas d'écriture (quota de 1000 écritures par jour)
    var prev = await env.PLANNING_DB.get('iptvsync:' + b.k, { type: 'json' }).catch(function () { return null; });
    if (prev) { var pat = prev.at; delete prev.at; delete b.doc.at; if (JSON.stringify(prev) === JSON.stringify(b.doc)) return out({ ok: true, at: pat, same: true }); }
    b.doc.at = Date.now();
    await env.PLANNING_DB.put('iptvsync:' + b.k, JSON.stringify(b.doc));
    return out({ ok: true, at: b.doc.at });
  }
  return out({ error: 'méthode' }, 405);
}

// Lecteur IPTV : liste de chaînes partagée par la synchro. Un appareil qui a pu la télécharger (l'appli Windows surtout, qui
// joint le fournisseur directement) en dépose une copie compressée ; les autres (iPhone…) la reprennent ici sans contacter le
// fournisseur (qui bloque souvent les relais, ou répond 429). Rangée sous l'empreinte du code de synchro et celle de la liste ;
// effacée au bout de 30 jours sans mise à jour.  GET ?k=&l=  (…&meta=1 : date seule)   POST ?k=&l=&enc=gzip  corps : la liste
var LIST_MAX = 20 * 1024 * 1024;
async function iptvSyncList(request, env, url) {
  var h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-List-At, X-List-Enc', 'Cache-Control': 'no-store' };
  var k = url.searchParams.get('k') || '', l = url.searchParams.get('l') || '';
  if (!/^[a-f0-9]{64}$/.test(k) || !/^[a-f0-9]{32}$/.test(l)) return new Response('clé invalide', { status: 400, headers: h });
  var key = 'iptvlist:' + k + ':' + l;
  if (request.method === 'GET') {
    if (url.searchParams.get('meta')) {
      var m = await env.PLANNING_DB.getWithMetadata(key, { type: 'stream' });
      if (m.value) try { m.value.cancel(); } catch (e) {}
      h['Content-Type'] = 'application/json';
      return new Response(JSON.stringify({ at: m.value && m.metadata ? m.metadata.at || 0 : 0 }), { status: 200, headers: h });
    }
    var r = await env.PLANNING_DB.getWithMetadata(key, { type: 'arrayBuffer' });
    if (!r.value) return new Response('', { status: 404, headers: h });
    h['Content-Type'] = 'application/octet-stream'; h['X-List-At'] = String((r.metadata && r.metadata.at) || 0); h['X-List-Enc'] = (r.metadata && r.metadata.enc) || '';
    return new Response(r.value, { status: 200, headers: h });
  }
  if (request.method === 'POST' && url.searchParams.get('del')) {   // copie retirée (« Mon abonnement », plus partagé) ; POST simple : pas de pré-vérification CORS
    await env.PLANNING_DB.delete(key);
    h['Content-Type'] = 'application/json';
    return new Response('{"ok":true}', { status: 200, headers: h });
  }
  if (request.method === 'POST') {
    var buf = await request.arrayBuffer();
    if (!buf.byteLength) return new Response('vide', { status: 400, headers: h });
    if (buf.byteLength > LIST_MAX) return new Response('trop volumineux', { status: 413, headers: h });
    var enc = url.searchParams.get('enc') === 'gzip' ? 'gzip' : '';
    await env.PLANNING_DB.put(key, buf, { metadata: { at: Date.now(), enc: enc }, expirationTtl: 30 * 86400 });
    h['Content-Type'] = 'application/json';
    return new Response('{"ok":true}', { status: 200, headers: h });
  }

  return new Response('méthode', { status: 405, headers: h });
}

// Sous-titres OpenSubtitles pour la page web et l'iPhone : OpenSubtitles refuse la vérification préalable (CORS) que le
// navigateur envoie avant une requête avec clé. La page envoie ici une requête simple (clé dans l'adresse ou le corps) ;
// seules la recherche (/subtitles) et la demande de téléchargement (/download) sont relayées, et pour nos sites seulement.
/* Top SensCritique de l'année (« Les meilleurs films de 2026 », « Les meilleures séries de 2026 ») : page du classement
   retrouvée par la recherche du site, puis lue (données de la page : __NEXT_DATA__ › __APOLLO_STATE__). Gardé 12 h.
   Réponse : { url, items: [{ t: titre, o: titre original, d: date de sortie, r: note, p: affiche }] } dans l'ordre du top. */
async function iptvScTop(request, url, ctx) {
  var o = request.headers.get('Origin') || '';
  var h = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.indexOf(o) >= 0 ? o : ALLOWED_ORIGIN, 'Vary': 'Origin', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=43200' };
  var k = url.searchParams.get('k'), y = +url.searchParams.get('y'), pid = url.searchParams.get('id') || '', psl = url.searchParams.get('s') || '';
  var poll0 = /^\d{3,9}$/.test(pid) && /^[A-Za-z0-9_]{3,120}$/.test(psl);   // un classement précis
  if (!poll0 && ((k !== 'films' && k !== 'series') || !(y >= 2000 && y <= 2100))) return new Response(JSON.stringify({ error: 'paramètres' }), { status: 400, headers: h });
  var cache = caches.default, ck = new Request('https://cache.local/sctop2/' + (poll0 ? 'p' + pid : k + '/' + y));
  var hit = await cache.match(ck); if (hit) { var hb = await hit.text(); return new Response(hb, { headers: h }); }
  var UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'Accept-Language': 'fr-FR,fr;q=0.9' };
  var slug = k === 'films' ? 'les_meilleurs_films_de_' + y : 'les_meilleures_series_de_' + y;
  var out = { url: '', items: [] };
  try {
    var m = poll0 ? [0, pid] : null;
    if (!poll0) { var q = k === 'films' ? 'meilleurs films de ' + y : 'meilleures séries de ' + y;
      var sr = await fetch('https://www.senscritique.com/search?query=' + encodeURIComponent(q), { headers: UA });
      var st = await sr.text(); m = new RegExp('/top/resultats/' + slug + '/(\\d+)').exec(st); }
    if (m) {
      out.url = 'https://www.senscritique.com/top/resultats/' + (poll0 ? psl : slug) + '/' + m[1];
      var pr = await fetch(out.url, { headers: UA }), html = await pr.text();
      var nd = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      var ap = nd ? ((JSON.parse(nd[1]).props || {}).pageProps || {}).__APOLLO_STATE__ || {} : {};
      var poll = ap['Poll:' + m[1]] || {}, refs = poll.minimalProducts || poll.products || [];
      out.items = refs.map(function (r) {
        var x = ap[r && r.__ref] || {}; if (!x.title) return null;
        var pic = x.medias && x.medias.picture || '';
        return { t: x.title, o: x.originalTitle || '', d: x.dateRelease || x.frenchReleaseDate || '', r: x.rating || 0, p: pic };
      }).filter(Boolean).slice(0, 100);
    }
  } catch (e) { out.error = String(e && e.message || e); }
  var body = JSON.stringify(out);
  if (out.items.length) ctx.waitUntil(cache.put(ck, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=43200' } })));
  return new Response(body, { headers: h });
}

async function iptvOst(request, url) {
  var o = request.headers.get('Origin') || '';
  var h = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.indexOf(o) >= 0 ? o : ALLOWED_ORIGIN, 'Vary': 'Origin', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  var err = function (m, s) { return new Response(JSON.stringify({ message: m }), { status: s, headers: h }); };
  if (ALLOWED_ORIGINS.indexOf(o) < 0) return err('Origine non autorisée', 403);
  var p = url.searchParams.get('p') || '', key = url.searchParams.get('k') || '';
  if (!/^[A-Za-z0-9]{20,64}$/.test(key)) return err('Clé invalide', 400);
  var init = { headers: { 'Api-Key': key, 'User-Agent': 'LecteurIPTV v1.0', 'Accept': 'application/json' } };
  if (request.method === 'GET' && /^\/subtitles\?[\w=&%.-]{1,300}$/.test(p)) init.method = 'GET';
  else if (request.method === 'POST' && p === '/download') {
    var b = await request.json().catch(function () { return null; });
    if (!b || !/^\d{1,12}$/.test(String(b.file_id))) return err('Fichier invalide', 400);
    init.method = 'POST'; init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify({ file_id: +b.file_id });
  } else return err('Requête non autorisée', 400);
  var r = await fetch('https://api.opensubtitles.com/api/v1' + p, init);
  return new Response(r.body, { status: r.status, headers: h });
}

async function iptvM3u(request, url) {
  var o = request.headers.get('Origin') || '';
  var h = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.indexOf(o) >= 0 ? o : ALLOWED_ORIGIN, 'Vary': 'Origin', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
  var err = function (m, s) { return new Response(m, { status: s, headers: h }); };
  if (request.method !== 'GET') return err('Méthode non autorisée', 405);
  if (ALLOWED_ORIGINS.indexOf(o) < 0) return err('Origine non autorisée', 403);
  var t;
  try { t = new URL(url.searchParams.get('url') || ''); } catch (e) { return err('Adresse invalide', 400); }
  if (!/^https?:$/.test(t.protocol)) return err('Adresse invalide', 400);
  var host = t.hostname.toLowerCase();
  if (host === 'localhost' || /\.(local|internal|localhost)$/.test(host) || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/.test(host))
    return err('Adresse non autorisée', 400);
  // Certains fournisseurs refusent selon le lecteur annoncé (codes maison, ex. 884) : on essaie ceux des applis IPTV courantes
  var r = null, codes = [];
  for (var ua of IPTV_UAS) {
    try { r = await fetch(t.toString(), { redirect: 'follow', headers: ua ? { 'User-Agent': ua, 'Accept': '*/*' } : { 'Accept': '*/*' } }); }
    catch (e) { r = null; codes.push('injoignable'); continue; }
    if (r.ok) break;
    codes.push(r.status);
    // « trop de demandes » (429) ou adresse inconnue (404) : changer d'identité n'y changerait rien et aggraverait le blocage
    if (r.status === 429 || r.status === 404) { r = null; break; }
    r = null;
  }
  if (!r) return err(codes.every(function (c) { return c === 'injoignable'; }) ? 'Serveur de la liste injoignable'
    : codes.indexOf(429) >= 0 ? 'Le serveur de la liste refuse pour l\'instant (trop de demandes, 429) : réessayer dans quelques heures'
    : 'Le serveur de la liste répond ' + codes.filter(function (c, i) { return c !== 'injoignable' && codes.indexOf(c) === i; }).join(', '), 502);
  var len = +(r.headers.get('Content-Length') || 0);
  if (len > IPTV_MAX) return err('Liste trop lourde', 413);
  var buf = await r.arrayBuffer();
  if (buf.byteLength > IPTV_MAX) return err('Liste trop lourde', 413);
  var text = new TextDecoder('utf-8').decode(buf);
  var head = text.slice(0, 4096).replace(/^﻿/, '').trim();
  // API Xtream Codes (ce que font la plupart des applis IPTV avec un lien get.php) : réponse JSON
  if (/\/player_api\.php$/i.test(t.pathname)) {
    if (!/^[\[{]/.test(head)) return err('Réponse inattendue du serveur IPTV', 422);
    h['Content-Type'] = 'application/json; charset=utf-8';
    return new Response(text, { status: 200, headers: h });
  }
  if (!/^#EXTM3U/i.test(head) && !/^#EXTINF/im.test(head) && !/^https?:\/\//im.test(head)) return err('Ce n\'est pas une liste M3U', 422);
  return new Response(text, { status: 200, headers: h });
}

async function handle(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
    var url = new URL(request.url);
    var path = url.pathname;
    if (url.hostname === HTTP_HOST && request.method === 'GET') return iptvHttpPage(url);
    if (path === '/iptv/m3u') return iptvM3u(request, url);
    if (path === '/iptv/ost') return iptvOst(request, url);
    if (path === '/iptv/sctop') return iptvScTop(request, url, ctx);
    if (path === '/iptv/sync') return iptvSync(request, env, url);
    if (path === '/iptv/synclist') return iptvSyncList(request, env, url);
    if (path === '/iptv/agenda') {                    // agenda sport préparé par GitHub (scripts/build-agenda.py) à partir de xmltvfr.fr
      var ag = await env.PLANNING_DB.get('iptv:agenda');
      return new Response(ag || '{"events":[]}', { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
    }
    if (path === '/iptv/epg' || path === '/iptv/guide') {   // guide des programmes préparé par GitHub (scripts/build-epg.py) à partir de xmltvfr.fr
      var eg = await env.PLANNING_DB.get('iptv:epg');
      return new Response(eg || '{"ch":{},"k":{}}', { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=900' } });
    }
    var body = await request.json().catch(function(){ return {}; });
    var appVer = url.searchParams.get('av');
    if (MIN_APP && appVer && !path.startsWith('/admin') && _verLt(appVer, MIN_APP)) return resp({ error: 'update', min: MIN_APP }, 426);

    // ============================================================
    // ADMIN ROUTES
    // ============================================================

    if (path === '/admin/login') {
      var pwd = body.password;
      if (!pwd) return resp({ error: 'Mot de passe manquant' }, 400);
      var storedHash = await env.PLANNING_DB.get(ADMIN_PASSWORD_HASH_KEY);
      if (!storedHash) {
        var defaultPwd = env.ADMIN_PASSWORD || 'admin123';
        storedHash = await sha256(defaultPwd);
        await env.PLANNING_DB.put(ADMIN_PASSWORD_HASH_KEY, storedHash);
      }
      var pwdHash = await sha256(pwd);
      if (pwdHash !== storedHash) return resp({ error: 'Mot de passe incorrect' }, 401);
      var token = randToken();
      await env.PLANNING_DB.put('admin_session:' + token, JSON.stringify({ expires: Date.now() + 8 * 60 * 60 * 1000 }), { expirationTtl: 8 * 60 * 60 });
      return resp({ token: token });
    }

    if (path === '/admin/users') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var list = await env.PLANNING_DB.list({ prefix: 'user:' });
      var users = [];
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      var userLinesIdx = {};
      for (var l in linesMap) {
        for (var e of linesMap[l]) {
          if (!userLinesIdx[e.userId]) userLinesIdx[e.userId] = [];
          userLinesIdx[e.userId].push({ ligne: l, profileId: e.profileId, name: e.profileName || e.profileId, weekVacs: e.weekVacs || [] });
        }
      }
      for (var key of list.keys) {
        if (key.name.startsWith('user:email:')) continue;
        var user = await env.PLANNING_DB.get(key.name, { type: 'json' });
        if (!user) continue;
        users.push({ userId: user.userId, email: user.email, name: user.name, createdAt: user.createdAt, profiles: user.profiles || {}, linesUsed: userLinesIdx[user.userId] || [] });
      }
      return resp({ users: users });
    }

    if (path === '/admin/reset-password') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var userId = body.userId, newPassword = body.newPassword;
      if (!userId || !newPassword) return resp({ error: 'Donnees manquantes' }, 400);
      var user = await env.PLANNING_DB.get('user:' + userId, { type: 'json' });
      if (!user) return resp({ error: 'Utilisateur introuvable' }, 404);
      user.pwHash = await hashPassword(newPassword);
      await env.PLANNING_DB.put('user:' + userId, JSON.stringify(user));
      return resp({ ok: true });
    }

    if (path === '/admin/delete-user') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var userId = body.userId;
      if (!userId) return resp({ error: 'UserId manquant' }, 400);
      var user = await env.PLANNING_DB.get('user:' + userId, { type: 'json' });
      if (!user) return resp({ error: 'Utilisateur introuvable' }, 404);
      await env.PLANNING_DB.delete('user:email:' + user.email);
      await env.PLANNING_DB.delete('user:' + userId);
      if (user.profiles) {
        for (var pid of Object.keys(user.profiles)) {
          await env.PLANNING_DB.delete('data:' + userId + ':' + pid);
          await env.PLANNING_DB.delete('rhfile:' + userId + ':' + pid);
        }
      }
      // Remove from lines map
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      for (var l in linesMap) {
        linesMap[l] = linesMap[l].filter(function(e){ return e.userId !== userId; });
        if (linesMap[l].length === 0) delete linesMap[l];
      }
      await env.PLANNING_DB.put('global:lines_used', JSON.stringify(linesMap));
      return resp({ ok: true });
    }

    if (path === '/admin/lines') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      return resp({ lines: linesMap });
    }

    if (path === '/admin/cleanup-lines') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      var removed = 0;
      for (var l in linesMap) {
        var cleaned = [];
        for (var entry of linesMap[l]) {
          if (await env.PLANNING_DB.get('user:' + entry.userId)) cleaned.push(entry);
          else removed++;
        }
        if (cleaned.length > 0) linesMap[l] = cleaned; else delete linesMap[l];
      }
      await env.PLANNING_DB.put('global:lines_used', JSON.stringify(linesMap));
      return resp({ ok: true, removed: removed, lines: linesMap });
    }

    if (path === '/admin/remove-from-line') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var ligne = body.ligne, userId = body.userId, profileId = body.profileId;
      if (!ligne || !userId) return resp({ error: 'Donnees manquantes' }, 400);
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      if (linesMap[ligne]) {
        linesMap[ligne] = linesMap[ligne].filter(function(e){
          return !(e.userId === userId && (!profileId || e.profileId === profileId));
        });
        if (linesMap[ligne].length === 0) delete linesMap[ligne];
      }
      await env.PLANNING_DB.put('global:lines_used', JSON.stringify(linesMap));
      return resp({ ok: true, lines: linesMap });
    }

    if (path === '/admin/cycles') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      return resp({ cycles: cycles });
    }

    if (path === '/admin/cycle/create') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var cycle = body.cycle;
      if (!cycle || !cycle.startDate || !cycle.weeks) return resp({ error: 'Donnees manquantes' }, 400);
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      cycle.id = randToken(8);
      cycle.createdAt = Date.now();
      // même équipe seulement (antenne, pool cadre, coordination) : le cycle d'une autre équipe ne change pas les lignes
      var activeCycle = cycles.find(function(c){ return (c.pool || 'antenne') === (cycle.pool || 'antenne') && (!c.endDate || c.endDate > new Date().toISOString().slice(0,10)); });
      var weekCountChanged = !activeCycle || activeCycle.weeks.length !== cycle.weeks.length;
      // nouvelle équipe (premier cycle cadre ou coordination) : personne n'a de ligne à choisir
      if (!activeCycle && (cycle.pool || 'antenne') !== 'antenne') weekCountChanged = false;
      cycle.weekCountChanged = weekCountChanged;
      cycles.push(cycle);
      cycles.sort(function(a,b){ return a.startDate.localeCompare(b.startDate); });
      await env.PLANNING_DB.put('global:cycles', JSON.stringify(cycles));
      if (weekCountChanged) {
        var list = await env.PLANNING_DB.list({ prefix: 'user:' });
        var pendingUsers = [];
        for (var key of list.keys) {
          if (key.name.startsWith('user:email:')) continue;
          var user = await env.PLANNING_DB.get(key.name, { type: 'json' });
          // seulement les gens de l'équipe du cycle
          if (user && (await userPoolsAt(env, user, cycle.startDate)).indexOf(cycle.pool || 'antenne') >= 0) pendingUsers.push(user.userId);
        }
        await env.PLANNING_DB.put('global:pending_line_choice:' + cycle.id, JSON.stringify({ cycleId: cycle.id, userIds: pendingUsers }));
      }
      return resp({ ok: true, cycle: cycle, weekCountChanged: weekCountChanged });
    }

    if (path === '/admin/cycle/update') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var cycle = body.cycle;
      if (!cycle || !cycle.weeks) return resp({ error: 'Donnees manquantes' }, 400);
      if (cycle.id === 'current') {
        await env.PLANNING_DB.put('global:cycle:current', JSON.stringify(cycle));
        return resp({ ok: true });
      }
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      var idx = cycles.findIndex(function(c){ return c.id === cycle.id; });
      if (idx === -1) return resp({ error: 'Cycle introuvable' }, 404);
      cycles[idx] = Object.assign(cycles[idx], cycle);
      await env.PLANNING_DB.put('global:cycles', JSON.stringify(cycles));
      return resp({ ok: true });
    }

    if (path === '/get-cycle') {
      var currentOverride = await env.PLANNING_DB.get('global:cycle:current', { type: 'json' });
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      // versions de l'app d'avant les équipes (sans « pools ») : seulement les cycles antenne, sinon elles prendraient
      // le cycle cadre ou coordination le plus récent comme le leur
      if (!body || !body.pools) cycles = cycles.filter(function(c){ return (c.pool || 'antenne') === 'antenne'; });
      var today = new Date().toISOString().slice(0,10);
      var futureCycle = cycles.filter(function(c){ return c.startDate > today; }).sort(function(a,b){ return a.startDate.localeCompare(b.startDate); })[0] || null;
      return resp({ currentOverride: currentOverride, futureCycle: futureCycle, cycles: cycles });
    }

    if (path === '/admin/vacations') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      return resp({ vacations: vacs });
    }
    if (path === '/get-vacations') {
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      return resp({ vacations: vacs });
    }
    if (path === '/admin/vacation/save') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var vac = body.vacation;
      if (!vac || !vac.name) return resp({ error: 'Champs manquants' }, 400);
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      var existing = vacs[vac.name] || {};
      var existingPrimes = existing.primes || { antenne: false, reel: false, coord: false };
      var newPrimes = vac.primes !== undefined ? {
        antenne: !!vac.primes.antenne,
        reel: !!vac.primes.reel,
        coord: !!vac.primes.coord
      } : existingPrimes;
      vacs[vac.name] = {
        deb: vac.deb || existing.deb || '',
        fin: vac.fin || existing.fin || '',
        dur: vac.dur !== undefined ? vac.dur : (existing.dur || 0),
        panier: vac.panier !== undefined ? !!vac.panier : !!existing.panier,
        mixte: vac.mixte !== undefined ? !!vac.mixte : !!existing.mixte,
        primes: newPrimes,
        type: vac.type || existing.type || 'week',
        cycleIds: existing.cycleIds || [],
        ...(vac.label ? { label: vac.label } : existing.label ? { label: existing.label } : {}),
        ...(vac.days && vac.days.length ? { days: vac.days } : {}),
        // équipes à qui une vacation hors grille est proposée ([] : à personne)
        ...(Array.isArray(vac.pools) ? { pools: vac.pools.filter(function(p){ return ['antenne','cadre','coord'].indexOf(p) >= 0; }) } : Array.isArray(existing.pools) ? { pools: existing.pools } : {}),
        // période de validité d'une vacation hors grille ('' : sans limite)
        ...(vac.from !== undefined ? (vac.from ? { from: vac.from } : {}) : existing.from ? { from: existing.from } : {}),
        ...(vac.to !== undefined ? (vac.to ? { to: vac.to } : {}) : existing.to ? { to: existing.to } : {}),
        // cat '' = revenir à la catégorie automatique
        ...(vac.cat !== undefined ? (vac.cat ? { cat: vac.cat } : {}) : existing.cat ? { cat: existing.cat } : {}),
        // version fusionnée dans une autre (masquée ; gardée pour les jours déjà posés)
        ...(vac.merged !== undefined ? (vac.merged ? { merged: String(vac.merged) } : {}) : existing.merged ? { merged: existing.merged } : {})
      };
      await env.PLANNING_DB.put('global:vacations', JSON.stringify(vacs));
      return resp({ ok: true });
    }
    // Plusieurs vacations et grilles écrites en une fois : des écritures enchaînées sur la même clé KV se perdent
    if (path === '/admin/bulk') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var KEEP = ['label','deb','fin','dur','panier','mixte','primes','type','cycleIds','days','pools','from','to','cat','merged'];
      var bv = body.vacations || {}, bc = body.cycles || {};
      if (Object.keys(bv).length) {
        var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
        Object.keys(bv).forEach(function(n){ var v = bv[n]; if (!n || !v || typeof v !== 'object') return; var o = {};
          KEEP.forEach(function(k){ if (v[k] !== undefined && v[k] !== null && v[k] !== '') o[k] = v[k]; });
          o.cycleIds = Array.isArray(o.cycleIds) ? o.cycleIds : []; vacs[n] = o; });
        await env.PLANNING_DB.put('global:vacations', JSON.stringify(vacs));
      }
      if (Object.keys(bc).length) {
        var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
        cycles.forEach(function(c){ if (Array.isArray(bc[c.id])) c.weeks = bc[c.id]; });
        await env.PLANNING_DB.put('global:cycles', JSON.stringify(cycles));
      }
      return resp({ ok: true });
    }
    if (path === '/admin/vacation/addcycle') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      var name = body.name; var cycId = body.cycleId;
      if (!name || !cycId || !vacs[name]) return resp({ error: 'Vacation ou cycle introuvable' }, 404);
      if (!vacs[name].cycleIds) vacs[name].cycleIds = [];
      if (!vacs[name].cycleIds.includes(cycId)) vacs[name].cycleIds.push(cycId);
      await env.PLANNING_DB.put('global:vacations', JSON.stringify(vacs));
      return resp({ ok: true });
    }
    if (path === '/admin/vacation/removecycle') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      var name = body.name; var cycId = body.cycleId;
      if (!name || !cycId || !vacs[name]) return resp({ error: 'Vacation introuvable' }, 404);
      vacs[name].cycleIds = (vacs[name].cycleIds || []).filter(function(c){ return c !== cycId; });
      await env.PLANNING_DB.put('global:vacations', JSON.stringify(vacs));
      return resp({ ok: true });
    }
    if (path === '/admin/vacation/delete') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var vacName = body.name;
      if (!vacName) return resp({ error: 'Nom manquant' }, 400);
      var vacs = await env.PLANNING_DB.get('global:vacations', { type: 'json' }) || {};
      delete vacs[vacName];
      await env.PLANNING_DB.put('global:vacations', JSON.stringify(vacs));
      return resp({ ok: true });
    }
    if (path === '/admin/cycle/delete') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var cycleId = body.cycleId;
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      cycles = cycles.filter(function(c){ return c.id !== cycleId; });
      await env.PLANNING_DB.put('global:cycles', JSON.stringify(cycles));
      await env.PLANNING_DB.delete('global:pending_line_choice:' + cycleId);
      return resp({ ok: true });
    }
    if (path === '/admin/change-password') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var newPwd = body.newPassword;
      if (!newPwd || newPwd.length < 6) return resp({ error: 'Mot de passe trop court' }, 400);
      await env.PLANNING_DB.put(ADMIN_PASSWORD_HASH_KEY, await sha256(newPwd));
      return resp({ ok: true });
    }

    if (path === '/admin/parse-cycle-pdf') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var pdfBase64 = body.pdfBase64;
      if (!pdfBase64) return resp({ error: 'PDF manquant' }, 400);
      if (!env.ANTHROPIC_API_KEY) return resp({ error: 'ANTHROPIC_API_KEY non configure dans les secrets Cloudflare' }, 500);
      var prompt = 'Analyse ce planning France Info. Retourne UNIQUEMENT un JSON valide (aucun texte avant ou apres, aucun bloc markdown).\n\nStructure attendue:\n{\n  "title": "titre complet du cycle",\n  "lines": [\n    {"name": "NOM_AGENT", "schedule": ["codeL","codeMa","codeMe","codeJ","codeV","codeSa","codeDi"]}\n  ],\n  "vacations": {\n    "CODE": {"deb": "HHhMM", "fin": "HHhMM", "dur": 480}\n  }\n}\n\nRegles:\n- Inclus UNIQUEMENT les lignes de la section "Antenne" — ignore completement la section "Pool Cadre"\n- schedule: null pour jour repos sans code, "RH" pour recuperation hebdomadaire, code exact sinon\n- vacations: une entree par code unique avec deb/fin extraits du tableau, dur = duree en minutes (fin - deb - pauses visibles)\n- Format heures: "HHhMM" (ex: "03h45", "00h30")';
      try {
        var claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: 'claude-haiku-4-5-20251001',
            max_tokens: 8192,
            messages: [{ role: 'user', content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
              { type: 'text', text: prompt }
            ]}]
          })
        });
        if (!claudeRes.ok) {
          var errBody = await claudeRes.json().catch(function(){ return {}; });
          return resp({ error: 'Erreur Claude API: ' + (errBody.error && errBody.error.message || claudeRes.status) }, 500);
        }
        var claudeData = await claudeRes.json();
        var text = (claudeData.content && claudeData.content[0] && claudeData.content[0].text) || '';
        text = text.replace(/^```(?:json)?\n?/m, '').replace(/\n?```\s*$/m, '').trim();
        var parsed = JSON.parse(text);
        return resp({ ok: true, data: parsed });
      } catch(e) {
        return resp({ error: 'Erreur: ' + e.message }, 500);
      }
    }

    if (path === '/cycles') {
      var cycles = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      return resp({ cycles: cycles });
    }

    if (path === '/pending-line-choice') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var list2 = await env.PLANNING_DB.list({ prefix: 'global:pending_line_choice:' });
      var pending = [];
      for (var key2 of list2.keys) {
        var data2 = await env.PLANNING_DB.get(key2.name, { type: 'json' });
        if (data2 && data2.userIds && data2.userIds.includes(session.userId)) {
          var cycles2 = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
          var cycle2 = cycles2.find(function(c){ return c.id === data2.cycleId; });
          if (cycle2 && (body && body.pools || (cycle2.pool || 'antenne') === 'antenne')) {
            var u2 = await env.PLANNING_DB.get('user:' + session.userId, { type: 'json' });
            if (!u2 || (await userPoolsAt(env, u2, cycle2.startDate)).indexOf(cycle2.pool || 'antenne') >= 0) pending.push(cycle2);
          }
        }
      }
      return resp({ pending: pending });
    }

    if (path === '/confirm-line-choice') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var cycleId = body.cycleId, profileId = body.profileId, ligne = body.ligne;
      var pendingKey = 'global:pending_line_choice:' + cycleId;
      var pendingData = await env.PLANNING_DB.get(pendingKey, { type: 'json' });
      if (pendingData) {
        pendingData.userIds = pendingData.userIds.filter(function(id){ return id !== session.userId; });
        // gardé pour l'admin (qui a choisi sa ligne), même quand plus personne n'est en attente
        pendingData.done = (pendingData.done || []).filter(function(id){ return id !== session.userId; }).concat([session.userId]);
        await env.PLANNING_DB.put(pendingKey, JSON.stringify(pendingData));
      }
      return resp({ ok: true });
    }

    // ── Message à tous (affiché à l'ouverture de l'app, une fois) ──
    if (path === '/announce') {
      return resp({ announce: await env.PLANNING_DB.get('global:announce', { type: 'json' }) });
    }
    if (path === '/admin/announce') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      if (body.action === 'clear') { await env.PLANNING_DB.delete('global:announce'); return resp({ ok: true }); }
      var txt = String(body.text || '').trim().slice(0, 1000);
      if (!txt) return resp({ error: 'Message vide' }, 400);
      var an = { id: randToken(6), text: txt, pool: ['antenne', 'cadre', 'coord'].indexOf(body.pool) >= 0 ? body.pool : 'all', at: Date.now() };
      await env.PLANNING_DB.put('global:announce', JSON.stringify(an));
      return resp({ ok: true, announce: an });
    }
    // ── Qui a choisi sa ligne dans les nouveaux cycles ──
    if (path === '/admin/line-choices') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var cyc = await env.PLANNING_DB.get('global:cycles', { type: 'json' }) || [];
      var lst = await env.PLANNING_DB.list({ prefix: 'global:pending_line_choice:' }), outL = [], names = {};
      var nameOf = async function (id) { if (names[id] === undefined) { var u = await env.PLANNING_DB.get('user:' + id, { type: 'json' }); names[id] = u ? (u.name || u.email || id) : null; } return names[id]; };
      for (var kk of lst.keys) {
        var pd = await env.PLANNING_DB.get(kk.name, { type: 'json' }); if (!pd) continue;
        var cy = cyc.find(function (c) { return c.id === pd.cycleId; }); if (!cy) continue;
        var pend = [], dn = [];
        // en attente : seulement les gens de l'équipe du cycle (les listes faites avant ce tri comptaient tout le monde)
        var keep = [];
        for (var id1 of (pd.userIds || [])) { var u1 = await env.PLANNING_DB.get('user:' + id1, { type: 'json' }); if (!u1) continue;
          if ((await userPoolsAt(env, u1, cy.startDate)).indexOf(cy.pool || 'antenne') < 0) continue;
          keep.push(id1); var n1 = await nameOf(id1); if (n1) pend.push(n1); }
        if (keep.length !== (pd.userIds || []).length) { pd.userIds = keep; await env.PLANNING_DB.put(kk.name, JSON.stringify(pd)); }
        for (var id2 of (pd.done || [])) { var n2 = await nameOf(id2); if (n2) dn.push(n2); }
        outL.push({ cycle: { id: cy.id, name: cy.name, pool: cy.pool || 'antenne', startDate: cy.startDate }, pending: pend, done: dn });
      }
      return resp({ choices: outL });
    }

    if (path === '/lines/register') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var ligne = body.ligne, profileId = body.profileId, profileName = body.profileName;
      if (!ligne || !profileId) return resp({ error: 'Donnees manquantes' }, 400);
      var linesBefore = await env.PLANNING_DB.get('global:lines_used');
      var linesMap = linesBefore ? JSON.parse(linesBefore) : {};
      // Remove current profile's previous registration (any line)
      for (var l in linesMap) {
        linesMap[l] = linesMap[l].filter(function(e){ return !(e.userId === session.userId && e.profileId === profileId); });
        if (linesMap[l].length === 0) delete linesMap[l];
      }
      // Clean orphaned entries on the target line (verify user accounts still exist)
      if (linesMap[ligne] && linesMap[ligne].length > 0) {
        var cleaned = [];
        for (var entry of linesMap[ligne]) {
          if (await env.PLANNING_DB.get('user:' + entry.userId)) cleaned.push(entry);
        }
        if (cleaned.length > 0) linesMap[ligne] = cleaned; else delete linesMap[ligne];
      }
      if (!linesMap[ligne]) linesMap[ligne] = [];
      linesMap[ligne].push({ userId: session.userId, userName: cleanName(body.userName) || session.userId, profileId: profileId, profileName: cleanName(profileName) || profileId, pool: ['antenne', 'cadre', 'coord'].indexOf(body.pool) >= 0 ? body.pool : 'antenne', weekVacs: body.weekVacs || [], regLine: body.regLine !== undefined ? body.regLine : parseInt(ligne.slice(1))-1, regWeek: body.regWeek || getMondayKey() });
      // Quota KV : les écritures sont limitées (lectures ~100x moins chères) → n'écrire que ce qui a changé
      // Ordre stable (sinon chaque ré-inscription réordonne la ligne et force une écriture)
      for (var l2 in linesMap) linesMap[l2].sort(function(a, b){ return (a.userId + ':' + a.profileId).localeCompare(b.userId + ':' + b.profileId); });
      var linesJson = JSON.stringify(linesMap);
      if (linesJson !== linesBefore) await env.PLANNING_DB.put('global:lines_used', linesJson);
      var monKey = body.regWeek || getMondayKey();
      var snapKey = 'lines:week:' + monKey;
      if (await env.PLANNING_DB.get(snapKey) !== linesJson) {
        await env.PLANNING_DB.put(snapKey, linesJson, { expirationTtl: 90 * 24 * 3600 });
      }
      // Toutes les semaines du profil dans une seule clé (au lieu d'une clé par semaine)
      var wvKey = 'weekvacs2:' + session.userId + ':' + profileId;
      var wvBefore = await env.PLANNING_DB.get(wvKey);
      var wvAll = wvBefore ? JSON.parse(wvBefore) : {};
      if (body.allWeekVacs && typeof body.allWeekVacs === 'object') {
        // Le client envoie les semaines futures (jusqu'à +26) qui ont des congés/absences : les autres n'en ont plus.
        // Les semaines passées sont conservées (historique de la vue semaine).
        var rTo = new Date(new Date(monKey + 'T12:00:00Z').getTime() + 26 * 7 * 864e5).toISOString().slice(0, 10);
        for (var wk0 in wvAll) if (wk0 > monKey && wk0 <= rTo) delete wvAll[wk0];
        Object.assign(wvAll, body.allWeekVacs);
      }
      if (body.weekVacs && body.weekVacs.length) wvAll[monKey] = body.weekVacs;
      var wvCutoff = new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      for (var wk in wvAll) if (wk < wvCutoff) delete wvAll[wk];
      var wvJson = JSON.stringify(Object.keys(wvAll).sort().reduce(function(o, k){ o[k] = wvAll[k]; return o; }, {}));
      if (wvJson !== (wvBefore || '{}')) await env.PLANNING_DB.put(wvKey, wvJson);
      return resp({ ok: true });
    }

    if (path === '/lines/unregister') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var profileId = body.profileId;
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      for (var l in linesMap) {
        linesMap[l] = linesMap[l].filter(function(e){ return !(e.userId === session.userId && e.profileId === profileId); });
        if (linesMap[l].length === 0) delete linesMap[l];
      }
      await env.PLANNING_DB.put('global:lines_used', JSON.stringify(linesMap));
      return resp({ ok: true });
    }

    if (path === '/lines/available') {
      if (!(await verifySession(request, env))) return resp({ error: 'Non authentifie' }, 401);
      var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      return resp({ lines: linesMap });
    }

    if (path === '/lines/week') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var currentMon = getMondayKey();
      var requestedMon = (body && body.monday) || currentMon;
      var linesMap, isHistorical = false;
      if (requestedMon < currentMon) {
        var snapshot = await env.PLANNING_DB.get('lines:week:' + requestedMon, { type: 'json' });
        if (snapshot) { linesMap = snapshot; isHistorical = true; }
        else { linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {}; }
      } else {
        linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
      }
      if (requestedMon !== currentMon) {
        var allEntries = [];
        for (var l in linesMap) { for (var e of linesMap[l]) allEntries.push(e); }
        await Promise.all(allEntries.map(async function(entry) {
          var all = await env.PLANNING_DB.get('weekvacs2:' + entry.userId + ':' + entry.profileId, { type: 'json' });
          var wv = all && all[requestedMon];
          // Ancien format (une clé par semaine), encore présent jusqu'à expiration
          if (!wv) wv = await env.PLANNING_DB.get('weekvacs:' + entry.userId + ':' + entry.profileId + ':' + requestedMon, { type: 'json' });
          entry.weekVacs = wv || [];
        }));
      }
      return resp({ lines: linesMap, monday: requestedMon, current: currentMon, isHistorical: isHistorical });
    }

    // ============================================================
    // AUTH
    // ============================================================

    // Vérifie pendant la saisie de l'inscription si l'email a déjà un compte
    if (path === '/auth/check-email') {
      var ce = String(body.email || '').trim().toLowerCase();
      if (!ce || ce.length > 120 || !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(ce)) return resp({ exists: false, valid: false });
      return resp({ exists: !!(await env.PLANNING_DB.get('user:email:' + ce)), valid: true });
    }

    // Code de vérification de l'email à l'inscription (6 chiffres, valable 10 min, 5 essais).
    // Actif seulement quand MAIL_FROM (adresse d'un domaine vérifié chez Resend) est configuré :
    // l'adresse de test de Resend n'envoie qu'au propriétaire du compte.
    if (path === '/auth/send-code') {
      var sc = String(body.email || '').trim().toLowerCase();
      if (!sc || sc.length > 120 || !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(sc)) return resp({ error: 'Email invalide' }, 400);
      if (!env.MAIL_FROM) return resp({ ok: true, required: false });
      if (await env.PLANNING_DB.get('user:email:' + sc)) return resp({ error: 'Adresse mail déjà utilisée' }, 409);
      var prev = await env.PLANNING_DB.get('regcode:' + sc, { type: 'json' });
      if (prev && Date.now() - prev.sentAt < 30000) return resp({ error: 'Patientez quelques secondes avant de redemander un code' }, 429);
      if (prev && prev.sends >= 5) return resp({ error: 'Trop de codes demandés : réessayez plus tard' }, 429);
      var rnd = new Uint32Array(1); crypto.getRandomValues(rnd);
      var code = String(rnd[0] % 1000000).padStart(6, '0');
      var mr = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM, to: sc, subject: 'Code de vérification : ' + code,
          html: '<p>Votre code pour créer votre compte franceinfo planning :</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">' + code + '</p><p>Il est valable 10 minutes.</p>' }),
      });
      if (!mr.ok) return resp({ error: 'Envoi du mail impossible, réessayez' }, 502);
      await env.PLANNING_DB.put('regcode:' + sc, JSON.stringify({ h: await sha256(sc + ':' + code), tries: 0, sentAt: Date.now(), sends: (prev ? prev.sends : 0) + 1 }), { expirationTtl: 600 });
      return resp({ ok: true, required: true });
    }

    if (path === '/auth/verify-code') {
      var vc = await checkRegCode(env, body.email, body.code);
      return vc === true ? resp({ ok: true }) : resp({ error: vc }, 400);
    }

    if (path === '/auth/register') {
      var email = body.email, password = body.password, name = cleanName(body.name);
      if (!email || !password || !name) return resp({ error: 'Champs manquants' }, 400);
      if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email) || email.length > 120) return resp({ error: 'Email invalide' }, 400);
      var emailKey = 'user:email:' + email.toLowerCase();
      var existing = await env.PLANNING_DB.get(emailKey);
      if (existing) return resp({ error: 'Email deja utilise' }, 409);
      if (env.MAIL_FROM) { var rc = await checkRegCode(env, email, body.code); if (rc !== true) return resp({ error: rc }, 400); }
      var userId = randToken(16);
      var pwHash = await hashPassword(password);
      var user = { userId: userId, email: email.toLowerCase(), name: name, pwHash: pwHash, createdAt: Date.now(), profiles: {} };
      if (env.MAIL_FROM) { user.emailVerified = true; await env.PLANNING_DB.delete('regcode:' + email.toLowerCase()); }
      await env.PLANNING_DB.put(emailKey, userId);
      await env.PLANNING_DB.put('user:' + userId, JSON.stringify(user));
      var token = randToken();
      await env.PLANNING_DB.put('session:' + token, JSON.stringify({ userId: userId, email: email.toLowerCase(), expires: Date.now() + 30*24*60*60*1000 }), { expirationTtl: 30*24*60*60 });
      return resp({ token: token, userId: userId, name: name, email: email.toLowerCase() });
    }

    if (path === '/auth/login') {
      var email = body.email, password = body.password;
      if (!email || !password) return resp({ error: 'Champs manquants' }, 400);
      var userId = await env.PLANNING_DB.get('user:email:' + email.toLowerCase());
      if (!userId) return resp({ error: 'Email ou mot de passe incorrect' }, 401);
      var user = await env.PLANNING_DB.get('user:' + userId, { type: 'json' });
      if (!user) return resp({ error: 'Compte introuvable' }, 401);
      var pwCheck = await verifyPassword(password, userId, user.pwHash);
      if (!pwCheck.ok) return resp({ error: 'Email ou mot de passe incorrect' }, 401);
      if (pwCheck.legacy) {
        // Conversion transparente de l'ancien hash SHA-256
        user.pwHash = await hashPassword(password);
        await env.PLANNING_DB.put('user:' + userId, JSON.stringify(user));
      }
      var token = randToken();
      await env.PLANNING_DB.put('session:' + token, JSON.stringify({ userId: userId, email: user.email, expires: Date.now() + 30*24*60*60*1000 }), { expirationTtl: 30*24*60*60 });
      return resp({ token: token, userId: userId, name: user.name, email: user.email });
    }

    if (path === '/auth/forgot') {
      var email = body.email;
      if (!email) return resp({ error: 'Email manquant' }, 400);
      var userId = await env.PLANNING_DB.get('user:email:' + email.toLowerCase());
      if (!userId) return resp({ ok: true });
      var resetToken = randToken(24);
      await env.PLANNING_DB.put('reset:' + resetToken, userId, { expirationTtl: 3600 });
      var resetUrl = appBase(request) + '?reset=' + resetToken;
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM || 'franceinfo planning <onboarding@resend.dev>', to: email, subject: 'Reinitialisation mot de passe', html: '<p>Lien pour réinitialiser le mot de passe (valable 1h) :</p><p><a href="' + resetUrl + '">' + resetUrl + '</a></p>' }),
      });
      return resp({ ok: true });
    }

    if (path === '/auth/reset') {
      var token = body.token, password = body.password;
      if (!token || !password) return resp({ error: 'Donnees manquantes' }, 400);
      var userId = await env.PLANNING_DB.get('reset:' + token);
      if (!userId) return resp({ error: 'Lien invalide ou expire' }, 400);
      var user = await env.PLANNING_DB.get('user:' + userId, { type: 'json' });
      if (!user) return resp({ error: 'Compte introuvable' }, 400);
      user.pwHash = await hashPassword(password);
      await env.PLANNING_DB.put('user:' + userId, JSON.stringify(user));
      await env.PLANNING_DB.delete('reset:' + token);
      return resp({ ok: true });
    }

    if (path === '/auth/logout') {
      var auth = request.headers.get('Authorization') || '';
      var tok = auth.replace('Bearer ', '').trim();
      if (tok) await env.PLANNING_DB.delete('session:' + tok);
      return resp({ ok: true });
    }

    if (path === '/auth/delete-account') {
      var auth = request.headers.get('Authorization') || '';
      var tok = auth.replace('Bearer ', '').trim();
      if (!tok) return resp({ error: 'Non authentifie' }, 401);
      var session = await env.PLANNING_DB.get('session:' + tok, { type: 'json' });
      if (!session) return resp({ error: 'Session invalide' }, 401);
      var userId = session.userId;
      var user = await env.PLANNING_DB.get('user:' + userId, { type: 'json' });
      if (user) {
        // Delete all profile data
        if (user.profiles) {
          for (var pid of Object.keys(user.profiles)) {
            await env.PLANNING_DB.delete('data:' + userId + ':' + pid);
            await env.PLANNING_DB.delete('weekvacs2:' + userId + ':' + pid);
            await env.PLANNING_DB.delete('rhfile:' + userId + ':' + pid);
          }
        }
        // Delete email lookup + user record
        await env.PLANNING_DB.delete('user:email:' + user.email);
        await env.PLANNING_DB.delete('user:' + userId);
        // Remove from lines map
        var linesMap = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {};
        for (var l in linesMap) {
          linesMap[l] = linesMap[l].filter(function(e){ return e.userId !== userId; });
          if (linesMap[l].length === 0) delete linesMap[l];
        }
        await env.PLANNING_DB.put('global:lines_used', JSON.stringify(linesMap));
      }
      // Delete session
      await env.PLANNING_DB.delete('session:' + tok);
      return resp({ ok: true });
    }

    // ============================================================
    // DATA
    // ============================================================

    // Fichier Excel original du tableau Gestion (pour l'ouvrir avec sa mise en page) : gardé à part des données, un par profil
    if (path === '/file/rh/save') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      if (!body.profileId || typeof body.b64 !== 'string' || !body.b64 || body.b64.length > 3000000) return resp({ error: 'Fichier invalide' }, 400);
      await env.PLANNING_DB.put('rhfile:' + session.userId + ':' + body.profileId, JSON.stringify({ name: String(body.name || 'tableau.xlsx').slice(0, 120), b64: body.b64, at: Date.now() }));
      return resp({ ok: true });
    }
    if (path === '/file/rh/get') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var fr = await env.PLANNING_DB.get('rhfile:' + session.userId + ':' + (body.profileId || ''), { type: 'json' });
      return resp({ file: fr || null });
    }
    if (path === '/data/save') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var profileId = body.profileId, data = body.data;
      if (!profileId || !data) return resp({ error: 'Donnees manquantes' }, 400);
      var dataKey = 'data:' + session.userId + ':' + profileId, newStr = JSON.stringify(data);
      var prevStr = null;
      try { prevStr = await env.PLANNING_DB.get(dataKey); } catch (e) {}
      // Un autre appareil a enregistré depuis la version sur laquelle l'app a travaillé : refus, avec la version actuelle
      // (l'app fusionne les deux puis renvoie). Sans « base » (anciennes versions de l'app) : enregistré comme avant.
      if (body.base && prevStr && _rev(prevStr) !== body.base) {
        var cur = null; try { cur = JSON.parse(prevStr); } catch (e) {}
        return resp({ error: 'conflict', rev: _rev(prevStr), data: cur }, 409);
      }
      // Historique : la version d'avant le premier enregistrement du jour est gardée 60 jours (une par jour)
      try {
        if (prevStr && prevStr !== newStr) {
          var bakKey = 'bak:' + session.userId + ':' + profileId + ':' + new Date().toISOString().slice(0, 10);
          if (!(await env.PLANNING_DB.get(bakKey))) await env.PLANNING_DB.put(bakKey, prevStr, { expirationTtl: 60 * 86400 });
        }
      } catch (e) {}
      await env.PLANNING_DB.put(dataKey, newStr);
      var newRev = _rev(newStr);
      var user = await env.PLANNING_DB.get('user:' + session.userId, { type: 'json' });
      if (user) {
        if (!user.profiles) user.profiles = {};
        var profileName = data && data.profile && data.profile.name || profileId;
        // Quota KV : ne réécrire le compte que si le profil est nouveau ou renommé
        if (!user.profiles[profileId] || user.profiles[profileId].name !== profileName || (profileName !== profileId && user.name !== profileName)) {
          user.profiles[profileId] = { name: profileName, updatedAt: Date.now() };
          // nom du compte (admin, connexion) : suit le nom du profil (l'app n'a plus qu'un profil par compte)
          if (profileName !== profileId) user.name = profileName;
          await env.PLANNING_DB.put('user:' + session.userId, JSON.stringify(user));
        }
      }
      return resp({ ok: true, rev: newRev });
    }

    if (path === '/data/load') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var profileId = body.profileId;
      if (!profileId) return resp({ error: 'ProfileId manquant' }, 400);
      var dstr = await env.PLANNING_DB.get('data:' + session.userId + ':' + profileId);
      var data = null; try { data = dstr ? JSON.parse(dstr) : null; } catch (e) {}
      return resp({ data: data, rev: dstr ? _rev(dstr) : null });
    }

    // Historique des versions d'un profil (une par jour, 60 jours) : liste des dates, puis lecture d'une version
    if (path === '/data/backups') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var pid = body.profileId;
      if (!pid) return resp({ error: 'ProfileId manquant' }, 400);
      var pre = 'bak:' + session.userId + ':' + pid + ':';
      var l = await env.PLANNING_DB.list({ prefix: pre });
      return resp({ dates: l.keys.map(function (k) { return k.name.slice(pre.length); }).sort().reverse() });
    }
    if (path === '/data/backup') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      if (!body.profileId || !/^\d{4}-\d\d-\d\d$/.test(body.date || '')) return resp({ error: 'Parametres manquants' }, 400);
      var bk = await env.PLANNING_DB.get('bak:' + session.userId + ':' + body.profileId + ':' + body.date, { type: 'json' });
      return resp({ data: bk });
    }

    if (path === '/data/list') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var user = await env.PLANNING_DB.get('user:' + session.userId, { type: 'json' });
      return resp({ profiles: (user && user.profiles) || {} });
    }

    if (path === '/data/saveProfile') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var profileId = body.profileId, name = body.name;
      var user = await env.PLANNING_DB.get('user:' + session.userId, { type: 'json' });
      if (!user) return resp({ error: 'Utilisateur introuvable' }, 404);
      if (!user.profiles) user.profiles = {};
      user.profiles[profileId] = { name: name, updatedAt: Date.now() };
      await env.PLANNING_DB.put('user:' + session.userId, JSON.stringify(user));
      return resp({ ok: true });
    }

    if (path === '/data/deleteProfile') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var profileId = body.profileId;
      var user = await env.PLANNING_DB.get('user:' + session.userId, { type: 'json' });
      if (user && user.profiles) { delete user.profiles[profileId]; await env.PLANNING_DB.put('user:' + session.userId, JSON.stringify(user)); }
      await env.PLANNING_DB.delete('data:' + session.userId + ':' + profileId);
      await env.PLANNING_DB.delete('rhfile:' + session.userId + ':' + profileId);
      return resp({ ok: true });
    }

    // ============================================================
    // GCAL SYNC
    // ============================================================

    if (path === '/gcal/sync-background') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      const profileId = body.profileId || 'default';
      const profileData = await env.PLANNING_DB.get('data:' + session.userId + ':' + profileId, { type: 'json' });
      if (!profileData || !profileData.profile || !profileData.profile.gcalTokens) {
        return resp({ error: 'Tokens Google manquants' }, 400);
      }
      const tokens = profileData.profile.gcalTokens;
      const calendarId = profileData.profile.gcalCalendarId || 'primary';
      if (!tokens.access_token && !tokens.refresh_token) return resp({ error: 'Tokens invalides' }, 400);
      if (!tokens.access_token || tokens.expiry < Date.now() - 60000) {
        const r2 = await refreshGToken(tokens.refresh_token, env);
        if (r2.access_token) {
          tokens.access_token = r2.access_token;
          tokens.expiry = Date.now() + (r2.expires_in || 3600) * 1000;
          await saveGTokens(env, session.userId, profileId, tokens);
        }
      }
      const events = body.events || [];
      if (!events.length) return resp({ ok: true, synced: 0 });
      const results = [];
      const calPath = '/calendars/' + encodeURIComponent(calendarId) + '/events';
      for (var i = 0; i < events.length; i++) {
        const ev = events[i];
        var r3;
        try {
          if (ev._delete && ev.googleEventId) {
            r3 = await calApi('DELETE', calPath + '/' + ev.googleEventId, null, tokens.access_token, tokens.refresh_token, env);
            results.push({ id: ev.id, deleted: true });
          } else if (!ev._delete && ev.googleEventId) {
            const evWithId = Object.assign({}, ev.event, { id: ev.googleEventId });
            r3 = await calApi('PUT', calPath + '/' + ev.googleEventId, evWithId, tokens.access_token, tokens.refresh_token, env);
            if (r3.status === 404 || r3.status === 410) {
              r3 = await calApi('POST', calPath, evWithId, tokens.access_token, tokens.refresh_token, env);
            }
            if (r3.status === 403 || r3.status === 429) {
              await new Promise(function(res){ setTimeout(res, 1000); });
              r3 = await calApi('PUT', calPath + '/' + ev.googleEventId, evWithId, tokens.access_token, tokens.refresh_token, env);
            }
            results.push({ id: ev.id, googleEventId: (r3.data && r3.data.id) || ev.googleEventId });
          }
          if (r3 && r3.newToken) tokens.access_token = r3.newToken;
          await new Promise(function(res){ setTimeout(res, 30); });
        } catch(e) {
          results.push({ id: ev.id, error: e.message });
        }
      }
      await env.PLANNING_DB.put('gcal_last_sync:' + session.userId + ':' + profileId, Date.now().toString());
      return resp({ ok: true, synced: results.length, results });
    }

    if (path === '/gcal/last-sync') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      const profileId = body.profileId || 'default';
      const lastSync = await env.PLANNING_DB.get('gcal_last_sync:' + session.userId + ':' + profileId);
      const syncProgress = await env.PLANNING_DB.get('gcal_sync_progress:' + session.userId + ':' + profileId, { type: 'json' });
      return resp({ lastSync: lastSync ? parseInt(lastSync) : 0, syncProgress: syncProgress || null });
    }

    if (path === '/gcal/sync-chunk') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      const profileId = body.profileId || 'default';
      const events = body.events || [];
      const chunkIndex = body.chunkIndex || 0;
      const totalChunks = body.totalChunks || 1;
      const startDate = body.startDate || null;
      const endDate = body.endDate || null;
      const profileData = await env.PLANNING_DB.get('data:' + session.userId + ':' + profileId, { type: 'json' });
      if (!profileData || !profileData.profile || !profileData.profile.gcalTokens) {
        return resp({ error: 'Tokens Google manquants' }, 400);
      }
      var tokens = profileData.profile.gcalTokens;
      const calendarId2 = profileData.profile.gcalCalendarId || 'primary';
      if (!tokens.access_token || tokens.expiry < Date.now() - 60000) {
        const rt = await refreshGToken(tokens.refresh_token, env);
        if (rt.access_token) {
          tokens.access_token = rt.access_token;
          tokens.expiry = Date.now() + (rt.expires_in || 3600) * 1000;
          await saveGTokens(env, session.userId, profileId, tokens);
        }
      }
      const calPath3 = '/calendars/' + encodeURIComponent(calendarId2) + '/events';
      let synced = 0;
      for (var ev4 of events) {
        try {
          if (ev4._delete && ev4.googleEventId) {
            var dr = await calApi('DELETE', calPath3 + '/' + ev4.googleEventId, null, tokens.access_token, tokens.refresh_token, env);
            if (dr.newToken) tokens.access_token = dr.newToken;
          } else if (!ev4._delete && ev4.googleEventId) {
            var evWithId2 = Object.assign({}, ev4.event, { id: ev4.googleEventId });
            var pr2 = await calApi('PUT', calPath3 + '/' + ev4.googleEventId, evWithId2, tokens.access_token, tokens.refresh_token, env);
            if (pr2.status === 404 || pr2.status === 410) {
              pr2 = await calApi('POST', calPath3, evWithId2, tokens.access_token, tokens.refresh_token, env);
            }
            if (pr2.status === 403 || pr2.status === 429) {
              await new Promise(function(res){ setTimeout(res, 1000); });
              pr2 = await calApi('PUT', calPath3 + '/' + ev4.googleEventId, evWithId2, tokens.access_token, tokens.refresh_token, env);
            }
            if (pr2.newToken) tokens.access_token = pr2.newToken;
          }
          synced++;
          await new Promise(function(res){ setTimeout(res, 30); });
        } catch(e) { /* continue */ }
      }
      const progress = { chunkIndex, totalChunks, startDate, endDate, updatedAt: Date.now() };
      await env.PLANNING_DB.put('gcal_sync_progress:' + session.userId + ':' + profileId, JSON.stringify(progress));
      if (chunkIndex >= totalChunks - 1) {
        await env.PLANNING_DB.put('gcal_last_sync:' + session.userId + ':' + profileId, Date.now().toString());
        await env.PLANNING_DB.delete('gcal_sync_progress:' + session.userId + ':' + profileId);
      }
      return resp({ ok: true, synced, chunkIndex, totalChunks, done: chunkIndex >= totalChunks - 1 });
    }

    // ============================================================
    // GOOGLE AUTH
    // ============================================================

    if (path === '/auth') {
      var action = body.action, code = body.code, refresh_token = body.refresh_token;
      if (action === 'exchange') {
        var tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code: code, client_id: CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: OAUTH_RU.indexOf(body.redirect_uri) >= 0 ? body.redirect_uri : appBase(request) + 'app/', grant_type: 'authorization_code' }),
        });
        var data = await tokenRes.json();
        return resp(data, tokenRes.status);
      } else if (action === 'refresh') {
        var data = await refreshGToken(refresh_token, env);
        return resp(data);
      }
      return resp({ error: 'Invalid action' }, 400);
    }

    // ============================================================
    // CALENDAR
    // ============================================================

    if (path === '/calendar') {
      var action = body.action, access_token = body.access_token, refresh_token = body.refresh_token;
      var calendarId = body.calendarId, calEvent = body.event, events = body.events;
      var token = access_token;

      if (action === 'listCalendars') {
        var r = await calApi('GET', '/users/me/calendarList', null, token, refresh_token, env);
        if (r.newToken) token = r.newToken;
        return resp(Object.assign({}, r.data, { newToken: r.newToken }), r.status);
      }

      if (action === 'resetCalendar') {
        var oldCal = calendarId;
        var savedColor = null;
        if (oldCal && oldCal !== 'primary') {
          var entry = await calApi('GET', '/users/me/calendarList/' + encodeURIComponent(oldCal), null, token, refresh_token, env);
          if (entry.newToken) token = entry.newToken;
          savedColor = entry.data && entry.data.backgroundColor;
          var delR = await calApi('DELETE', '/calendars/' + encodeURIComponent(oldCal), null, token, refresh_token, env);
          if (delR.newToken) token = delR.newToken;
          if (delR.status !== 204 && delR.status !== 404) {
            return resp({ error: 'Suppression du calendrier échouée', detail: delR.data, newToken: token !== access_token ? token : null }, 502);
          }
        }
        var newR = await calApi('POST', '/calendars', { summary: 'franceinfo', timeZone: 'Europe/Paris' }, token, null, env);
        if (newR.newToken) token = newR.newToken;
        if (newR.data && newR.data.id) {
          await calApi('POST', '/users/me/calendarList', { id: newR.data.id }, token, null, env);
          if (savedColor) {
            await calApi('PATCH', '/users/me/calendarList/' + encodeURIComponent(newR.data.id),
              { backgroundColor: savedColor, foregroundColor: '#ffffff' }, token, null, env);
          }
        }
        return resp({ id: newR.data && newR.data.id, newToken: token !== access_token ? token : null });
      }

      if (action === 'createCalendar') {
        var r = await calApi('POST', '/calendars', calEvent, token, refresh_token, env);
        if (r.newToken) token = r.newToken;
        if (r.data.id) await calApi('POST', '/users/me/calendarList', { id: r.data.id }, token, null, env);
        return resp(Object.assign({}, r.data, { newToken: r.newToken }), r.status);
      }

      if (action === 'deleteCalendar') {
        var cal = calendarId || body.calendarId;
        if (!cal || cal === 'primary') return resp({ error: 'Cannot delete primary calendar' }, 400);
        var r = await calApi('DELETE', '/calendars/' + encodeURIComponent(cal), null, token, refresh_token, env);
        if (r.newToken) token = r.newToken;
        return resp({ ok: true, newToken: r.newToken || null }, r.status === 204 ? 200 : r.status);
      }

      if (action === 'countEvents') {
        var cal3 = calendarId || 'primary';
        var calPath4 = '/calendars/' + encodeURIComponent(cal3) + '/events';
        var countUrl = calPath4 + '?maxResults=2500&singleEvents=true';
        var countR = await calApi('GET', countUrl, null, token, refresh_token, env);
        if (countR.newToken) token = countR.newToken;
        var totalItems = (countR.data && countR.data.items) || [];
        var total = totalItems.length;
        if (countR.data && countR.data.nextPageToken) total = '2500+';
        return resp({ total, newToken: token !== access_token ? token : null });
      }

      if (action === 'clearAll') {
        var cal2 = calendarId || 'primary';
        var calPath2 = '/calendars/' + encodeURIComponent(cal2) + '/events';
        var pageToken2 = body.pageToken || null;
        var listUrl2 = calPath2 + '?maxResults=40&singleEvents=true' + (pageToken2 ? '&pageToken=' + pageToken2 : '');
        var listR2 = await calApi('GET', listUrl2, null, token, refresh_token, env);
        if (listR2.newToken) token = listR2.newToken;
        var items2 = (listR2.data && listR2.data.items) || [];
        var nextPageToken2 = listR2.data && listR2.data.nextPageToken;
        var deleted2 = 0;
        for (var ev3 of items2) {
          if (ev3.id) {
            await calApi('DELETE', calPath2 + '/' + ev3.id, null, token, refresh_token, env);
            await new Promise(function(res){ setTimeout(res, 20); });
            deleted2++;
          }
        }
        return resp({ ok: true, deleted: deleted2, done: !nextPageToken2, nextPageToken: nextPageToken2||null, newToken: token !== access_token ? token : null });
      }

      if (action === 'fullSync') {
        var fsCal = calendarId || 'primary';
        var desired = events || [];
        var fsPath = '/calendars/' + encodeURIComponent(fsCal) + '/events';
        var fsToken = token;
        var fsStartDate = body.startDate || null;
        var fsEndDate = body.endDate || null;

        // Build map of desired events by googleEventId
        var desiredMap = {};
        for (var di = 0; di < desired.length; di++) {
          var dev = desired[di];
          if (dev.googleEventId) desiredMap[dev.googleEventId] = dev;
        }

        // List current Google Calendar events in time window (paginated)
        var existing = {};
        var fsPageToken = null;
        do {
          var fsListUrl = fsPath + '?maxResults=250&singleEvents=true';
          if (fsStartDate) fsListUrl += '&timeMin=' + encodeURIComponent(fsStartDate + 'T00:00:00Z');
          if (fsEndDate) fsListUrl += '&timeMax=' + encodeURIComponent(fsEndDate + 'T23:59:59Z');
          if (fsPageToken) fsListUrl += '&pageToken=' + fsPageToken;
          var fsListR = await calApi('GET', fsListUrl, null, fsToken, refresh_token, env);
          if (fsListR.newToken) fsToken = fsListR.newToken;
          var fsItems = (fsListR.data && fsListR.data.items) || [];
          for (var fi = 0; fi < fsItems.length; fi++) {
            var item = fsItems[fi];
            if (item.id) existing[item.id] = item;
          }
          fsPageToken = fsListR.data && fsListR.data.nextPageToken;
        } while (fsPageToken);

        // Compute diff
        var fsCreate = [], fsUpdate = [], fsDelete = [];
        var desiredIds = Object.keys(desiredMap);
        for (var dii = 0; dii < desiredIds.length; dii++) {
          var gid = desiredIds[dii];
          var dv = desiredMap[gid];
          if (!existing[gid]) {
            fsCreate.push(dv);
          } else {
            var ex = existing[gid];
            var exStart = ex.start && (ex.start.date || (ex.start.dateTime || '').slice(0, 16));
            var dvStart = dv.event.start && (dv.event.start.date || (dv.event.start.dateTime || '').slice(0, 16));
            var changed = ex.summary !== dv.event.summary ||
              (ex.description || '') !== (dv.event.description || '') ||
              (ex.colorId || '') !== (dv.event.colorId || '') ||
              exStart !== dvStart;
            if (changed) fsUpdate.push(dv);
          }
        }
        var existingIds = Object.keys(existing);
        for (var eii = 0; eii < existingIds.length; eii++) {
          var eid = existingIds[eii];
          if (!desiredMap[eid]) fsDelete.push(eid);
        }

        var fsCreated = 0, fsUpdated = 0, fsDeleted = 0, fsFailed = 0;
        var FS_PARALLEL = 3;
        var FS_BATCH_DELAY = 300;

        async function fsApply(method, path, data) {
          var r = await calApi(method, path, data, fsToken, refresh_token, env);
          if (r.newToken) fsToken = r.newToken;
          if (r.status === 429 || r.status === 403) {
            await new Promise(function(res){ setTimeout(res, 5000); });
            r = await calApi(method, path, data, fsToken, refresh_token, env);
            if (r.newToken) fsToken = r.newToken;
            if (r.status === 429 || r.status === 403) {
              await new Promise(function(res){ setTimeout(res, 10000); });
              r = await calApi(method, path, data, fsToken, refresh_token, env);
              if (r.newToken) fsToken = r.newToken;
            }
          }
          return r;
        }

        for (var fci = 0; fci < fsCreate.length; fci += FS_PARALLEL) {
          var cBatch = fsCreate.slice(fci, fci + FS_PARALLEL);
          await Promise.all(cBatch.map(async function(cev) {
            try {
              var cData = Object.assign({}, cev.event, { id: cev.googleEventId });
              var cr = await fsApply('POST', fsPath, cData);
              if (cr.status === 200 || cr.status === 201) fsCreated++;
              else fsFailed++;
            } catch(e) { fsFailed++; }
          }));
          if (fci + FS_PARALLEL < fsCreate.length) await new Promise(function(res){ setTimeout(res, FS_BATCH_DELAY); });
        }

        for (var fui = 0; fui < fsUpdate.length; fui += FS_PARALLEL) {
          var uBatch = fsUpdate.slice(fui, fui + FS_PARALLEL);
          await Promise.all(uBatch.map(async function(uev) {
            try {
              var uData = Object.assign({}, uev.event, { id: uev.googleEventId });
              var ur = await fsApply('PUT', fsPath + '/' + uev.googleEventId, uData);
              if (ur.status === 200) fsUpdated++;
              else fsFailed++;
            } catch(e) { fsFailed++; }
          }));
          if (fui + FS_PARALLEL < fsUpdate.length) await new Promise(function(res){ setTimeout(res, FS_BATCH_DELAY); });
        }

        for (var fdi = 0; fdi < fsDelete.length; fdi += FS_PARALLEL) {
          var dBatch = fsDelete.slice(fdi, fdi + FS_PARALLEL);
          await Promise.all(dBatch.map(async function(deid) {
            try {
              var dr = await fsApply('DELETE', fsPath + '/' + deid, null);
              if (dr.status === 204 || dr.status === 200 || dr.status === 404 || dr.status === 410) fsDeleted++;
            } catch(e) { fsFailed++; }
          }));
          if (fdi + FS_PARALLEL < fsDelete.length) await new Promise(function(res){ setTimeout(res, FS_BATCH_DELAY); });
        }

        return resp({ ok: true, created: fsCreated, updated: fsUpdated, deleted: fsDeleted, failed: fsFailed, newToken: fsToken !== access_token ? fsToken : null });
      }

      if (action === 'batchSync') {
        var cal = calendarId || 'primary';
        var evList = events || [];
        if (!evList.length) return resp({ results: [], newToken: null });
        var latestToken = token;
        var calPath = '/calendars/' + encodeURIComponent(cal) + '/events';
        async function processEv(ev) {
          var tok = latestToken;
          var r;
          try {
            if (ev._delete && ev.googleEventId) {
              r = await calApi('DELETE', calPath + '/' + ev.googleEventId, null, tok, refresh_token, env);
              if (r.newToken) return { id: ev.id, deleted: true, _tok: r.newToken };
              if (r.status === 404 || r.status === 410) return { id: ev.id, deleted: false, skipped: true };
              return { id: ev.id, deleted: true };
            } else if (!ev._delete && ev.googleEventId) {
              var evData = ev.stable ? Object.assign({}, ev.event, { id: ev.googleEventId }) : ev.event;
              r = await calApi(ev.stable ? 'PUT' : 'POST', ev.stable ? calPath + '/' + ev.googleEventId : calPath, evData, tok, refresh_token, env);
              if (r.newToken) tok = r.newToken;
              if (r.status === 404 || r.status === 410) {
                r = await calApi('POST', calPath, evData, tok, refresh_token, env);
                if (r.newToken) tok = r.newToken;
              }
              return { id: ev.id, googleEventId: r.data.id || ev.googleEventId, _tok: tok !== latestToken ? tok : null };
            } else if (!ev._delete) {
              r = await calApi('POST', calPath, ev.event, tok, refresh_token, env);
              if (r.newToken) tok = r.newToken;
              return { id: ev.id, googleEventId: r.data && r.data.id, _tok: tok !== latestToken ? tok : null };
            }
          } catch(e) {}
          return { id: ev.id, googleEventId: ev.googleEventId };
        }
        var results = [];
        var GROUP = 5;
        for (var gi = 0; gi < evList.length; gi += GROUP) {
          var grp = await Promise.all(evList.slice(gi, gi + GROUP).map(processEv));
          for (var j = 0; j < grp.length; j++) {
            var item = grp[j];
            if (item._tok) { latestToken = item._tok; delete item._tok; }
            results.push(item);
          }
        }
        return resp({ results: results, newToken: latestToken !== access_token ? latestToken : null });
      }

      return resp({ error: 'Invalid action' }, 400);
    }

    if (path === '/sync-status') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Unauthorized' }, 401);
      if (body.action === 'set') {
        await env.PLANNING_DB.put(
          'sync_state:' + session.userId,
          JSON.stringify({ status: body.status||'idle', current: body.current||0, total: body.total||0, ts: Date.now() }),
          { expirationTtl: 60 }
        );
        return resp({ ok: true });
      }
      const state = await env.PLANNING_DB.get('sync_state:' + session.userId, { type: 'json' });
      return resp(state || { status: 'idle', current: 0, total: 0 });
    }

    // ============================================================
    // ASYNC FULL SYNC (Google Calendar Batch API, fire-and-forget)
    // ============================================================

    if (path === '/gcal/fullsync-start') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      const profileId = body.profileId || 'default';
      const calendarId = body.calendarId || null;
      const events = body.events || [];
      const startDate = body.startDate || null;
      const endDate = body.endDate || null;

      const profileData = await env.PLANNING_DB.get('data:' + session.userId + ':' + profileId, { type: 'json' });
      if (!profileData || !profileData.profile || !profileData.profile.gcalTokens) {
        return resp({ error: 'Tokens Google manquants' }, 400);
      }
      var tokens = Object.assign({}, profileData.profile.gcalTokens);
      const calId = calendarId || profileData.profile.gcalCalendarId || 'primary';

      if (!tokens.access_token || tokens.expiry < Date.now() - 60000) {
        var rt = await refreshGToken(tokens.refresh_token, env);
        if (rt.access_token) {
          tokens.access_token = rt.access_token;
          tokens.expiry = Date.now() + (rt.expires_in || 3600) * 1000;
          await saveGTokens(env, session.userId, profileId, tokens);
        } else if (rt.error) {
          // invalid_grant = autorisation Google expirée ou révoquée → il faut reconnecter Google Agenda
          return resp({ error: 'Google : ' + (rt.error === 'invalid_grant' ? 'autorisation expirée ou révoquée' : (rt.error_description || rt.error)), reconnect: true }, 502);
        }
      }

      const fsCalPath = '/calendars/' + encodeURIComponent(calId) + '/events';
      var fsExisting = {};
      var fsPT = null;
      do {
        var fsListUrl = fsCalPath + '?maxResults=250&singleEvents=true';
        if (startDate) fsListUrl += '&timeMin=' + encodeURIComponent(startDate + 'T00:00:00Z');
        if (endDate) fsListUrl += '&timeMax=' + encodeURIComponent(endDate + 'T23:59:59Z');
        if (fsPT) fsListUrl += '&pageToken=' + fsPT;
        var fsLR = await calApi('GET', fsListUrl, null, tokens.access_token, tokens.refresh_token, env);
        if (fsLR.newToken) tokens.access_token = fsLR.newToken;
        // Échec de lecture de l'agenda : ne pas continuer comme si l'agenda était vide
        if (fsLR.status >= 400) return resp({ error: googleErr(fsLR), reconnect: fsLR.status === 401 }, 502);
        var fsIt = (fsLR.data && fsLR.data.items) || [];
        for (var k = 0; k < fsIt.length; k++) { if (fsIt[k].id) fsExisting[fsIt[k].id] = fsIt[k]; }
        fsPT = fsLR.data && fsLR.data.nextPageToken;
      } while (fsPT);

      var fsDesiredMap = {};
      for (var di = 0; di < events.length; di++) {
        if (events[di].googleEventId) fsDesiredMap[events[di].googleEventId] = events[di];
      }
      var fsOps = [];
      var fsDesiredIds = Object.keys(fsDesiredMap);
      for (var dii = 0; dii < fsDesiredIds.length; dii++) {
        var fsgid = fsDesiredIds[dii]; var fsdv = fsDesiredMap[fsgid];
        if (!fsExisting[fsgid]) {
          fsOps.push({ type: 'create', googleEventId: fsgid, event: fsdv.event });
        } else {
          var fsex = fsExisting[fsgid];
          var fsExStart = fsex.start && (fsex.start.date || (fsex.start.dateTime || '').slice(0, 16));
          var fsDvStart = fsdv.event.start && (fsdv.event.start.date || (fsdv.event.start.dateTime || '').slice(0, 16));
          var fsChanged = fsex.summary !== fsdv.event.summary ||
            (fsex.description || '') !== (fsdv.event.description || '') ||
            (fsex.colorId || '') !== (fsdv.event.colorId || '') ||
            fsExStart !== fsDvStart;
          if (fsChanged) fsOps.push({ type: 'update', googleEventId: fsgid, event: fsdv.event });
        }
      }
      var fsExIds = Object.keys(fsExisting);
      for (var eii = 0; eii < fsExIds.length; eii++) {
        if (!fsDesiredMap[fsExIds[eii]]) fsOps.push({ type: 'delete', googleEventId: fsExIds[eii] });
      }

      if (fsOps.length === 0) {
        await env.PLANNING_DB.put('gcal_last_sync:' + session.userId + ':' + profileId, Date.now().toString());
        return resp({ ok: true, ops: 0 });
      }

      await env.PLANNING_DB.put('sync_state:' + session.userId,
        JSON.stringify({ status: 'syncing', current: 0, total: fsOps.length, ts: Date.now() }),
        { expirationTtl: 120 });

      const _userId = session.userId;
      const _profileId = profileId;
      const _tokens = tokens;
      const _fsOps = fsOps;
      const _calId = calId;

      ctx.waitUntil((async function() {
        try {
          var batchResult = await gcalBatchOps(_fsOps, _calId, _tokens.access_token, _tokens.refresh_token, env);
          if (batchResult.newToken) {
            _tokens.access_token = batchResult.newToken;
            _tokens.expiry = Date.now() + 3600 * 1000;
            await saveGTokens(env, _userId, _profileId, _tokens);
          }
          var allFailed = batchResult.failed > 0 && batchResult.failed === _fsOps.length;
          if (!allFailed) await env.PLANNING_DB.put('gcal_last_sync:' + _userId + ':' + _profileId, Date.now().toString());
          await env.PLANNING_DB.put('sync_state:' + _userId,
            JSON.stringify(allFailed
              ? { status: 'error', message: 'Google a refusé toutes les modifications (' + batchResult.failed + ')', ts: Date.now() }
              : { status: 'done', current: _fsOps.length - batchResult.failed, total: _fsOps.length, failed: batchResult.failed, ts: Date.now() }),
            { expirationTtl: 60 });
          await env.PLANNING_DB.put('gcal_debug:' + _userId + ':' + _profileId,
            JSON.stringify({ ts: Date.now(), ops: _fsOps.length, failed: batchResult.failed, ok: true }),
            { expirationTtl: 300 });
        } catch(e) {
          await env.PLANNING_DB.put('gcal_debug:' + _userId + ':' + _profileId,
            JSON.stringify({ ts: Date.now(), error: e.message, stack: e.stack }),
            { expirationTtl: 300 });
          await env.PLANNING_DB.put('sync_state:' + _userId,
            JSON.stringify({ status: 'error', message: e.message, ts: Date.now() }),
            { expirationTtl: 60 });
        }
      })());

      return resp({ ok: true, ops: fsOps.length, started: true });
    }

    if (path === '/get-pay-config') {
      var config = await env.PLANNING_DB.get('global:pay-config', { type: 'json' }) || null;
      return resp({ config: config });
    }
    if (path === '/admin/pay-config/save') {
      if (!await verifyAdmin(request, env)) return resp({ error: 'Non autorise' }, 401);
      var config = body.config;
      if (!config) return resp({ error: 'Config manquante' }, 400);
      await env.PLANNING_DB.put('global:pay-config', JSON.stringify(config));
      return resp({ ok: true });
    }
    if (path === '/gcal/sync-debug') {
      const session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      const profileId = body.profileId || 'default';
      const log = await env.PLANNING_DB.get('gcal_debug:' + session.userId + ':' + profileId, { type: 'json' });
      return resp({ log: log });
    }

    // ============================================================
    // NOTIFICATIONS PUSH
    // ============================================================
    // ============================================================
    // BOURSE AUX ÉCHANGES : propositions de jours entre collègues d'une même équipe
    // Clé swaps:<équipe> → liste ; une proposition disparaît après sa date
    // ============================================================
    if (path === '/swap/list' || path === '/swap/post' || path === '/swap/answer' || path === '/swap/close') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var pool = ['antenne', 'cadre', 'coord'].indexOf(body.pool) >= 0 ? body.pool : 'antenne';
      var skey = 'swaps:' + pool, sBefore = await env.PLANNING_DB.get(skey);
      var offers = sBefore ? JSON.parse(sBefore) : [], today = parisToday();
      offers = offers.filter(function(o) { return o.date >= today; });
      var me = session.userId, who = cleanName(body.userName) || me, notify = [];
      var dLbl = function(d) { return new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); };
      if (path === '/swap/post') {
        var date = String(body.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) return resp({ error: 'Date invalide' }, 400);
        if (offers.filter(function(o) { return o.uid === me; }).length >= 8) return resp({ error: 'Huit propositions au plus' }, 400);
        if (offers.some(function(o) { return o.uid === me && o.date === date; })) return resp({ error: 'Ce jour est déjà proposé' }, 400);
        var off = { id: crypto.randomUUID().slice(0, 8), uid: me, name: who, date: date, vac: cleanName(body.vac).slice(0, 12), hours: cleanName(body.hours).slice(0, 24),
          kind: body.kind === 'cede' ? 'cede' : 'echange', note: cleanName(body.note ? String(body.note).slice(0, 120) : ''), at: Date.now(), answers: [], done: null };
        offers.push(off);
        // toute l'équipe (inscrite sur une ligne), sauf l'auteur
        var lm = await env.PLANNING_DB.get('global:lines_used', { type: 'json' }) || {}, seen = {};
        for (var ln in lm) for (var en of lm[ln]) if ((en.pool || 'antenne') === pool && en.userId !== me) seen[en.userId] = 1;
        notify = Object.keys(seen).map(function(u) { return { uid: u, msg: { title: (off.kind === 'cede' ? 'Jour cédé' : 'Échange proposé') + ' · ' + off.vac, body: who + ' : ' + dLbl(date) + (off.hours ? ', ' + off.hours : '') + (off.note ? ' — ' + off.note : ''), tag: 'swap-' + off.id, url: './?swap=1' } }; });
      }
      if (path === '/swap/answer' || path === '/swap/close') {
        var off2 = offers.find(function(o) { return o.id === body.id; });
        if (!off2) return resp({ error: 'Proposition retirée ou passée' }, 404);
        if (path === '/swap/answer') {
          if (off2.uid === me || off2.done) return resp({ error: 'Réponse impossible' }, 400);
          var had = off2.answers.some(function(a) { return a.uid === me; });
          off2.answers = off2.answers.filter(function(a) { return a.uid !== me; });
          if (!body.remove) {
            off2.answers.push({ uid: me, name: who, msg: cleanName(body.msg ? String(body.msg).slice(0, 120) : ''), at: Date.now() });
            if (!had) notify = [{ uid: off2.uid, msg: { title: 'Réponse à votre proposition', body: who + ' pour le ' + dLbl(off2.date) + (body.msg ? ' — ' + cleanName(String(body.msg).slice(0, 120)) : ''), tag: 'swap-a-' + off2.id, url: './?swap=1' } }];
          }
        } else {
          if (off2.uid !== me) return resp({ error: 'Pas votre proposition' }, 403);
          var pick = body.with ? off2.answers.find(function(a) { return a.uid === body.with; }) : null;
          if (pick) { off2.done = { uid: pick.uid, name: pick.name, at: Date.now() };
            notify = [{ uid: pick.uid, msg: { title: 'Échange conclu', body: off2.name + ' a choisi votre réponse pour le ' + dLbl(off2.date) + '. À enregistrer dans les deux plannings.', tag: 'swap-d-' + off2.id, url: './?swap=1' } }]; }
          else offers = offers.filter(function(o) { return o !== off2; });
        }
      }
      offers.sort(function(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at; });
      var sJson = JSON.stringify(offers);
      if (sJson !== (sBefore || '[]')) await env.PLANNING_DB.put(skey, sJson);
      // notifications envoyées après la réponse
      if (notify.length) ctx.waitUntil((async function() {
        for (var n of notify) {
          var pr = await env.PLANNING_DB.get('push:u:' + n.uid, { type: 'json' });
          for (var sb of ((pr && pr.subs) || [])) { try { await sendPush(env, sb, n.msg); } catch (e) {} }
        }
      })());
      return resp({ offers: offers, me: me });
    }

    if (path === '/push/key') {
      var v = await getVapid(env);
      return resp({ key: v.pub });
    }

    if (path === '/push/subscribe' || path === '/push/alerts' || path === '/push/unsubscribe' || path === '/push/test') {
      var session = await verifySession(request, env);
      if (!session) return resp({ error: 'Non authentifie' }, 401);
      var pkey = 'push:u:' + session.userId;
      var rec = await env.PLANNING_DB.get(pkey, { type: 'json' }) || { subs: [], alerts: {}, sent: {} };
      var sub = body.sub;
      if (path === '/push/subscribe') {
        if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return resp({ error: 'Abonnement invalide' }, 400);
        rec.subs = (rec.subs || []).filter(function(x) { return x.endpoint !== sub.endpoint; });
        rec.subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
        if (rec.subs.length > 5) rec.subs = rec.subs.slice(-5);
      }
      if (path === '/push/unsubscribe') {
        rec.subs = (rec.subs || []).filter(function(x) { return !sub || x.endpoint !== sub.endpoint; });
        if (!rec.subs.length) { await env.PLANNING_DB.delete(pkey); return resp({ ok: true }); }
      }
      if ((path === '/push/subscribe' || path === '/push/alerts') && body.profileId && Array.isArray(body.alerts)) {
        if (!rec.alerts) rec.alerts = {};
        rec.alerts[body.profileId] = body.alerts.slice(0, 20).map(function(a) {
          return { at: String(a.at || '').slice(0, 10), tag: String(a.tag || '').slice(0, 60), title: String(a.title || '').slice(0, 80), body: String(a.body || '').slice(0, 200) };
        });
      }
      if (path === '/push/test') {
        var n = 0;
        for (var s2 of (rec.subs || [])) { try { if (await sendPush(env, s2, { title: 'Planning', body: 'test cedric', tag: 'test', url: './' }) < 300) n++; } catch (e) {} }
        return resp({ ok: n > 0, sent: n });
      }
      if (path === '/push/alerts' && !(rec.subs || []).length) return resp({ ok: true, subs: 0 });
      await env.PLANNING_DB.put(pkey, JSON.stringify(rec));
      return resp({ ok: true, subs: rec.subs.length });
    }

    return resp({ error: 'Not found' }, 404);
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: cors });
    }
}

async function scheduled(event, env, ctx) {
    var today = parisToday(), cursor;
    do {
      var page = await env.PLANNING_DB.list({ prefix: 'push:u:', cursor: cursor });
      for (var k of page.keys) {
        try {
          var rec = await env.PLANNING_DB.get(k.name, { type: 'json' });
          if (rec && (rec.subs || []).length) await pushSendDue(env, k.name.slice(7), rec, today);
        } catch (e) { console.warn('push', k.name, e.message); }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
}
