// Construit la version télé (Samsung Tizen 6, moteur Chromium 76) du lecteur IPTV à partir de lecteur/iptv/index.html :
// code converti pour ce moteur (esbuild), CSS traduit (inset, gap des lignes flexibles, dvh, min()), mise en page 1920×1080,
// déplacement à la télécommande, vidéo en plein écran.
// Usage : node lecteur/scripts/build-tv.js lecteur/iptv/index.html sortie/tv.html   (esbuild requis : npm install --no-save esbuild)
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('Usage : node lecteur/scripts/build-tv.js lecteur/iptv/index.html sortie/tv.html'); process.exit(1); }
let html = fs.readFileSync(src, 'utf8');
const TARGET = 'chrome76';

/* ---------- CSS ---------- */
const sides = v => { const p = v.trim().split(/\s+/); const [t, r = t, b = t, l = r] = p; return `top:${t};right:${r};bottom:${b};left:${l}`; };
function mediaRanges(css) {                      // zones des blocs @media (on n'y ajoute pas de marges de remplacement)
  const ranges = []; const re = /@media[^{]*\{/g; let m;
  while ((m = re.exec(css))) { let d = 1, i = re.lastIndex; while (i < css.length && d) { if (css[i] === '{') d++; else if (css[i] === '}') d--; i++; } ranges.push([m.index, i]); }
  return ranges;
}
const AR = [];
function convertCss(css) {
  css = css.replace(/inset:\s*([^;}!]+)/g, (_, v) => sides(v));
  css = css.replace(/(\d+)dvh/g, '$1vh');
  css = css.replace(/:focus-visible/g, ':focus');
  // lumière du liseré (style verre) : pas de souris sur la télé, valeur de repos sans calc() dans rgba
  css = css.replace(/calc\(([\d.]+) \+ [\d.]+ \* var\(--gl,0\)\)/g, '$1').replace(/calc\([\d.]+ \* var\(--gl,0\)\)/g, '0');
  // « gap » des lignes flexibles (Chromium 84+) : marges entre enfants, seulement si le moteur ne connaît pas (classe html.nogap)
  const media = mediaRanges(css), extra = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g; let m;
  while ((m = rule.exec(css))) {
    if (media.some(([a, b]) => m.index >= a && m.index < b)) continue;
    const sel = m[1].trim(), body = m[2];
    if (!/display:\s*(inline-)?flex/.test(body) || sel.startsWith('@')) continue;
    const g = body.match(/(?:^|;)\s*gap:\s*([^;]+)/); if (!g) continue;
    const [rowGap, colGap = rowGap] = g[1].trim().split(/\s+/);
    const column = /flex-direction:\s*column/.test(body);
    const sels = sel.split(',').map(s => s.trim()).filter(Boolean);
    extra.push(sels.map(s => `html.nogap ${s}>*+*`).join(',') + `{margin-${column ? 'top' : 'left'}:${column ? rowGap : colGap}}`);
  }
  // « aspect-ratio » (Chromium 88+) inconnu du moteur : règles relevées, hauteur posée par le script de la télé (TV_AR)
  const ar = /([^{}]+)\{([^{}]*)\}/g; let n;
  while ((n = ar.exec(css))) {
    if (media.some(([a, b]) => n.index >= a && n.index < b)) continue;
    const r = n[2].match(/aspect-ratio:\s*([\d.]+)\s*(?:\/\s*([\d.]+))?/); if (!r || /(^|;)\s*height:\s*(?!auto)/.test(n[2])) continue;
    AR.push({ s: n[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), r: (+r[2] || 1) / +r[1] });
  }
  return css + '\n/* Remplacement de « gap » (moteur ancien) */\n' + extra.join('\n');
}
html = html.replace(/<!--police-->[\s\S]*?<!--\/police-->\n?/, '');   // (télé : police intégrée ci-dessous, rien à télécharger)
// police Inter intégrée (le moteur de la télé n'a ni Segoe UI ni SF : il prenait sa police de secours, peu lisible)
let FONT = '';
try { FONT = `@font-face{font-family:'InterTV';font-style:normal;font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,${fs.readFileSync(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')).toString('base64')}) format('woff2')}
html.tv{--font:'InterTV',sans-serif}html.tv body{-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}\n`; }
catch (e) { console.warn('Police Inter absente (npm install @fontsource-variable/inter) : police de la télé'); }
html = html.replace(/<style>([\s\S]*?)<\/style>/, (_, css) => `<style>${convertCss(css)}\n${FONT}${TV_CSS()}</style>`);

/* ---------- JavaScript : conversion pour Chromium 76 ---------- */
// TOUS les blocs <script> de la page (script principal, info-bulles, garde-fou du démarrage…) : un seul bloc oublié avec une
// syntaxe récente (?. ??) bloque le démarrage sur la télé ; puis les commandes de la télé, en dernier
html = html.replace(/<script>([\s\S]*?)<\/script>/g, (_, js) => `<script>${esbuild.transformSync(js, { target: TARGET, loader: 'js', charset: 'utf8' }).code}</script>`);
html = html.replace(/(\s*<\/body>)(?![\s\S]*<\/body>)/, (tail) => `\n<script>${esbuild.transformSync(TV_JS(), { target: TARGET, loader: 'js', charset: 'utf8' }).code}</script>${tail}`);
// Avant tout : mode télé, lecture par le lecteur de la télé d'abord, détection du « gap » flexible
html = html.replace('<head>', `<head>\n<script>document.documentElement.className+=' tv';window.PREFER_NATIVE=true;window.TV_SIMPLE=true;window.TV_BUILD='${new Date().toISOString()}';window.TV_AR=${JSON.stringify(AR)};</script>`);
// titre attendu par le chargeur de l'appli installée (lecteur/tv/index.html) pour accepter la page du site
html = html.replace('<title>Lecteur</title>', '<title>Lecteur IPTV · TV</title>');

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log('OK   ' + out + ' (' + Math.round(html.length / 1024) + ' Ko)');

/* ---------- Mise en page télé (1920×1080, vue à 3 m) ---------- */
function TV_CSS() { return `
/* ===== Version télé ===== */
html.tv body{zoom:1.3;padding:0 40px;box-sizing:border-box}   /* marge sur les côtés : les télés rognent le bord de l image */
/* Fluidité (moteur lent) : pas d'animations, sauf l'indicateur de chargement (ombres gardées : relief comme sur le PC) */
html.tv *,html.tv *::before,html.tv *::after{transition:none!important;animation:none!important}
html.tv .spin{animation:sp .8s linear infinite!important}
html.tv img,html.tv .sq,html.tv .sq img,html.tv .poster .im{filter:none!important}
html.tv .sq,html.tv .poster .im,html.tv .tile .face{background:#2b2a28!important}
html.tv .modal{background:rgba(0,0,0,.7)}
html.tv #trackMenu,html.tv #stats,html.tv #qualMenu{background:rgba(22,22,21,.9)}
html.tv #qualMenu button:focus,html.tv #trackMenu button:focus,html.tv #qualMenu .qfav:focus{background:#55534e!important;color:#fff!important;box-shadow:none!important;outline:none!important}
html.tv #qualMenu button:focus *,html.tv #trackMenu button:focus *{color:#fff!important}
html.tv #qualMenu [data-qepg],html.tv #qualMenu [data-qtest],html.tv #qualMenu [data-mpvback],html.tv #qualMenu [data-tveng],html.tv #qualMenu .tvinfo{display:none!important}
html.tv #qualMenu .q{min-width:120px;flex:none}html.tv #qualMenu .r{flex:1;min-width:0;max-width:none}html.tv #qualMenu .qfav{flex:none;margin-left:12px}
html.tv #trackMenu{display:flex;flex-direction:column}html.tv #trackMenu[hidden]{display:none}html.tv #trackMenu .tveng{order:9}
html.tv #qualMenu{left:auto!important;right:48px!important;top:auto!important;bottom:212px!important;max-height:calc(100vh - 290px)}html.tv #qualMenu button,html.tv #trackMenu button{font-size:14px;padding:7px 10px}html.tv #qualMenu .tvinfo{padding:8px 12px 4px;font-size:13px;color:rgba(255,255,255,.55)}html.tv #qualMenu .r{font-size:14px}
html.tv,html.tv body{cursor:none}
html.tv body.solo.ui.playing:not(.tvlist) #vbar{display:flex!important;position:fixed;left:48px;right:48px;bottom:150px;z-index:40;opacity:1!important;pointer-events:auto!important;background:none;padding:0;gap:10px;font-size:17px}
html.tv body:not(.solo) #vbar,html.tv body.tvlist #vbar{display:none!important}
html.tv body.solo.playing:not(.tvlist) #vbar{display:flex!important;position:fixed;left:48px;right:48px;z-index:40;background:none;padding:0;transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s}
html.tv body.solo:not(.ui) #vbar{opacity:0!important;transform:translateY(14px);visibility:hidden;pointer-events:none!important}
html.tv body.solo.ui #vbar{opacity:1;transform:none;visibility:visible;transition:opacity .22s ease,transform .22s ease,visibility 0s}
html.tv body.solo #now{transition:opacity .22s ease}
html.tv #vbar{flex-wrap:wrap;align-items:center;overflow:visible!important;bottom:128px!important}html.tv #vbar>*{margin-right:6px}
html.tv #vbar .tm,html.tv #vbar #vbRange,html.tv #nowFav,html.tv #prevBtn,html.tv #nextBtn{display:none!important}
html.tv #vbar #vbLive{margin-left:auto}
html.tv #tvTl{order:-1;flex:0 0 100%;display:flex;align-items:center;margin:0 0 6px;padding:8px 0;outline:none;box-shadow:none!important;background:transparent!important}
html.tv #tvTl .t{font-size:13px;color:rgba(255,255,255,.8);min-width:50px;font-variant-numeric:tabular-nums}html.tv #tvTl .t1{text-align:right}
html.tv #tvTl .t0.on{background:#fff;color:#000;font-weight:600;border-radius:7px;padding:1px 6px;text-align:center}
html.tv #tvTl .bar{position:relative;flex:1;height:4px;margin:0 12px;border-radius:2px;background:rgba(255,255,255,.22);overflow:visible!important}
html.tv #tvTl .av{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:rgba(255,255,255,.4);padding:0;margin:0;border:0}
html.tv #tvTl .pl{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:#fff;padding:0!important;margin:0!important;border:0!important;display:block!important}
html.tv #tvTl .mk{position:absolute;display:none;top:-6px;width:16px;height:16px;margin-left:-8px;border-radius:50%;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.45)}
html.tv #tvTl:focus .bar{height:4px}html.tv #tvTl:focus .mk,html.tv #tvTl.scrub .mk{display:block}
/* boutons de la barre : ronds, mêmes tailles ; sélection = rond blanc, icône noire */
html.tv #vbar .vb,html.tv #vbar #trackBtn,html.tv #vbar #guideBtn{width:38px;height:38px;padding:0;border-radius:50%!important;display:flex;align-items:center;justify-content:center;background:transparent;border:0;box-shadow:none!important}
html.tv #vbar svg{width:20px;height:20px}
html.tv #vbar #vbLive{padding-left:22px!important}html.tv #vbar #vbLive::before{background:rgba(255,255,255,.55)!important}html.tv #vbar.tvlive #vbLive::before{background:#e5322d!important}html.tv #trackMenu [data-subfile]{display:none!important}
html.tv body:not(.hasep) #vbar .vep,html.tv body:not(.live):not(.rplay) #vbar #vbStart,html.tv #vbar:not(.hasrp) #vbStart{display:none!important}
html.tv #vbar #qualBtn{display:none!important}html.tv #vbar #tvChBtn svg{fill:none!important;stroke:#fff;stroke-width:2;stroke-linecap:round}
html.tv #vbar #trackBtn svg,html.tv #vbar #guideBtn svg{fill:none!important;stroke:#fff;stroke-width:2}
html.tv #vbar #vbLive,html.tv #vbar .qsel{height:28px;padding:0 11px;border-radius:14px!important;border:0;background:rgba(255,255,255,.14);color:#fff;font-size:12px;font-weight:600;letter-spacing:.04em;box-shadow:none!important;display:inline-flex;align-items:center}
html.tv #vbar .qsel svg{width:14px;height:14px;stroke:#fff;fill:none}
html.tv #vbar button:focus{background:#fff!important;color:#000!important;box-shadow:none!important;outline:none!important}
html.tv #vbar button:focus svg{stroke:#000!important}html.tv #vbar button:focus svg text{fill:#000!important}html.tv #vbar #vbPlay:focus svg path,html.tv #vbar #vbPlay:focus svg rect{fill:#000!important}
html.tv #trackMenu{left:auto!important;right:48px!important;top:auto!important;bottom:212px!important;max-height:calc(100vh - 290px)}
html.tv #homeList .qb{margin-left:12px}html.tv #homeList .hpb{max-width:none;margin-right:4px}

html.tv #vbar #vbWin,html.tv #vbar #vbFull,html.tv #vbar #vbVol,html.tv #vbar #vbMute,html.tv #vbar #statsBtn,html.tv #vbar #matchBtn,html.tv #vbar .vsep,html.tv #vbar #vbSrc{display:none!important}
html.tv body.solo.ui.vidle #now{opacity:1;pointer-events:auto}
html.tv #pipBtn,html.tv #moreBtn,html.tv #pasteBtn,html.tv label.btn,html.tv details,html.tv #demoBtn,html.tv #miniMove,html.tv #miniSize,html.tv #soloBtn,html.tv #soloExit{display:none!important}
/* Élément sélectionné : anneau qui suit les coins arrondis (le contour « outline » reste carré sur ce moteur) ; ombre permise ici seulement */
html.tv :focus{outline:none!important;box-shadow:0 0 0 3px #1b1b1a,0 0 0 6px #fff!important;z-index:2}
html.tv .chip:focus,html.tv header .btn:focus,html.tv .pnb:focus,html.tv .btn:focus,html.tv button:not(.tvc):not(.poster):not(.sq):not(.ch):not(.chr):not(.hbig):focus{background:#fff!important;color:#000!important;box-shadow:none!important}
html.tv .chip:focus svg,html.tv header .btn:focus svg,html.tv .pnb:focus svg,html.tv .btn:focus svg,html.tv button:not(.tvc):not(.poster):not(.sq):not(.ch):not(.chr):not(.hbig):focus svg{color:#000;stroke:currentColor}
html.tv .poster:focus{box-shadow:none!important}
html.tv .poster:focus .im{box-shadow:0 0 0 3px #1b1b1a,0 0 0 6px #fff!important}
html.tv .sq:focus{background:#3a3936!important}
html.tv .sq:focus .play{opacity:1;transform:none}
html.tv .ch:focus{background:var(--bg3)}
/* Tailles fixes là où le moteur ne connaît pas aspect-ratio ni min() */
html.tv .sq{height:220px}
html.tv .poster .im{height:225px}
html.tv .vgrid{grid-template-columns:repeat(auto-fill,150px)}
html.tv .vd .cv{height:255px}
html.tv body.homeview.mini:not(.herodock) #player{width:420px}
html.tv body.homeview.mini #screen{height:236px}
html.tv #groups{width:340px;max-width:none}
/* Plein écran : l'image seule, le bandeau (chaîne, programme, boutons) apparaît à la télécommande */
/* bandeau de la chaîne : bas de l'image en fondu, logo, nom, émission ; seuls boutons : version (HD…) et programme */
html.tv body.solo #now{top:auto;left:0;right:0;bottom:0;display:flex;align-items:flex-end;gap:22px;padding:150px 56px 40px;border:0!important;border-radius:0!important;background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.55) 35%,rgba(0,0,0,.9))!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important}
html.tv body.solo #now .logo{width:54px;height:54px;flex:none;border-radius:16px;background:rgba(255,255,255,.1)!important}
html.tv body.solo #now .logo .ini{font-size:22px}
html.tv body.solo #now .meta{min-width:0;flex:1}
html.tv body.solo #now .meta .nm{font-size:21px;font-weight:600;letter-spacing:-.01em;gap:12px}
html.tv body.solo #now #nowEpg{font-size:14px;color:rgba(255,255,255,.78);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
html.tv body.solo #now #nowEpg b{color:#fff;font-weight:600}
html.tv #prevBtn,html.tv #nextBtn{display:none!important}
/* Version simplifiée : la TV seule (chaînes, programme, différé, haut de l'accueil) ; ni films et séries, ni agenda, ni onglet Favoris */
html.tv .psearch,html.tv [data-ptab="apparence"],html.tv [data-ptab="sources"],html.tv [data-ptab="aide"],
html.tv #statsBtn,html.tv #vbWin,html.tv #vbFull,html.tv #matchBtn,html.tv #nowFav,html.tv #vbMute,html.tv #vbVol,html.tv #plModal .pgrp,
html.tv body>header,html.tv main::before{display:none!important}
html.tv #vodBtn,html.tv #agendaBtn,html.tv [data-tvt="fav"],html.tv [data-tvt="agenda"],html.tv #vodSide{display:none!important}
/* Liste des chaînes par-dessus l'image (Retour en plein écran, touche bleue ou « Liste des chaînes ») */
html.tv body.solo.tvlist #channels,html.tv body.solo.tvlistout #channels{display:flex!important;flex-direction:column;position:fixed;left:0;top:0;bottom:0;width:360px;z-index:50;background:rgba(18,18,17,.62);padding:20px 12px;animation:tvIn .24s ease-out}
html.tv body.solo.tvlistout:not(.tvlist) #channels{animation:tvOut .2s ease-in forwards}
@keyframes tvIn{from{opacity:0;transform:translateX(-40px)}to{opacity:1;transform:none}}@keyframes tvOut{from{opacity:1;transform:none}to{opacity:0;transform:translateX(-40px)}}
@keyframes tvUp{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
html.tv #qualMenu:not([hidden]),html.tv #trackMenu:not([hidden]){animation:tvUp .2s ease-out}
html.tv body.solo.tvlist #channels>*:not(#homeList),html.tv body.solo.tvlistout #channels>*:not(#homeList){display:none!important}
html.tv body.solo.tvlistout #homeList,html.tv body.solo.tvlist #homeList{display:block!important;flex:1;min-height:0;overflow:auto;-webkit-mask-image:none;mask-image:none}
html.tv body:not(.solo) main{visibility:hidden}   /* plus d'accueil : rien derrière tant que la chaîne et le guide ne sont pas là */
html.tv body.tvlist #now{visibility:hidden}   /* bandeau de la chaîne caché sous le guide (il dépassait à droite) */
html.tv #side .pg:focus{background:#55534e!important;box-shadow:none!important;outline:none!important;border-radius:10px}
html.tv .chr:focus{background:#55534e!important;box-shadow:none!important;outline:none!important}   /* ligne du guide sélectionnée : fond plus clair seulement */
/* guide : lignes plus grandes ; logos entiers (le moteur ne connaît pas « :has », qui laissait déborder les logos larges : ils étaient rognés) */
html.tv #homeList .chr{padding:7px 12px;gap:12px;border-radius:12px}
html.tv #homeList .chr .lg{width:68px;height:40px;overflow:visible;background:transparent!important}
html.tv #homeList .chr .lg img,html.tv #homeList .chr .lg img.wd{width:auto;max-width:100%;max-height:100%;object-fit:contain}
html.tv #homeList .chr .l{font-size:17px;gap:8px}
html.tv #homeList .chr .e{font-size:13px;margin-top:2px}
html.tv #homeList h3,html.tv #homeList .hl{font-size:14px}
html.tv #tvBoot{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;background:#161615;color:#f3f2ef;display:flex;align-items:center;justify-content:center;font:26.15px sans-serif;transition:opacity .4s!important}   /* = « Chargement… » du lanceur (34 px, page à 1.3), par-dessus l'éclairage de nuit */
html.tv #tvNight{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;pointer-events:none;background:rgb(70,32,0);opacity:0}
/* aide des touches : en haut à droite, discrète ; touches dessinées (pastilles de couleur pour la télécommande) */
html.tv #tvHint{position:fixed;right:44px;top:30px;z-index:60;display:none;align-items:center;gap:18px;padding:10px 18px;border-radius:14px;background:rgba(0,0,0,.55);color:rgba(255,255,255,.82);font-size:14px;font-weight:500;white-space:nowrap}
html.tv #tvHint{display:none!important}   /* aide des touches retirée (demandé) */
html.tv #tvHint span{display:flex;align-items:center;gap:7px}
html.tv #tvHint kbd{font:600 12px/1 inherit;font-family:inherit;color:#fff;padding:4px 7px;border-radius:6px;background:rgba(255,255,255,.16)}
html.tv #tvHint i{width:11px;height:11px;border-radius:50%;display:inline-block}
`; }

/* ---------- Télécommande : flèches pour aller d'un élément à l'autre, OK, Retour, chaînes +/-, touches de couleur ---------- */
function TV_JS() { return String.raw`
(function () {
  var root = document.documentElement;
  // « gap » des lignes flexibles connu du moteur ?
  var t = document.createElement('div'); t.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute';
  t.appendChild(document.createElement('div')); t.appendChild(document.createElement('div')); document.body.appendChild(t);
  if (t.scrollHeight !== 1) root.classList.add('nogap'); t.remove();

  // hauteur des cadres à proportions fixes (affiches 16/9, cadre du lecteur…) : le moteur ignore « aspect-ratio »
  if (!(window.CSS && CSS.supports && CSS.supports('aspect-ratio', '1/1')) && window.TV_AR && TV_AR.length) {
    var arPend = false;
    var arFit = function () { arPend = false;
      for (var i = 0; i < TV_AR.length; i++) { var l; try { l = document.querySelectorAll(TV_AR[i].s); } catch (e) { continue; }
        for (var j = 0; j < l.length; j++) { var e = l[j], w = e.offsetWidth; if (!w) continue; var h = Math.round(w * TV_AR[i].r) + 'px'; if (e.style.height !== h) e.style.height = h; } } };
    var arReq = function () { if (!arPend) { arPend = true; requestAnimationFrame(arFit); } };
    new MutationObserver(arReq).observe(document.body, { childList: true, subtree: true });
    addEventListener('resize', arReq); arReq(); setInterval(arReq, 2000);
  }
  // écran de chargement jusqu'à la chaîne lancée avec le guide et ses images (logos) chargées, 25 s au plus
  var boot = document.createElement('div'); boot.id = 'tvBoot'; boot.textContent = 'Chargement…'; document.body.appendChild(boot);
  // son coupé tant que l'écran de chargement est là (la chaîne démarre derrière), rendu à sa disparition
  var bootMute = !video.muted; video.muted = true;
  var bootT0 = Date.now(), bootEnd = function () { if (!boot.parentNode) return; boot.style.opacity = '0'; setTimeout(function () { boot.remove(); if (bootMute) { video.muted = false; try { muteMark(); } catch (e) {} } }, 400); };
  var bootChk = function () {
    if (!boot.parentNode) return;
    var el = Date.now() - bootT0;
    if (el > 25000 || document.querySelector('.modal.open')) return bootEnd();          // (Paramètres : abonnement à déverrouiller)
    if (!document.body.classList.contains('solo')) return setTimeout(bootChk, 200);   // chaîne pas encore lancée avec le guide
    var ims = document.querySelectorAll('img'), wait = 0;
    for (var i = 0; i < ims.length; i++) { var r = ims[i].getBoundingClientRect(); if (r.top < innerHeight && r.bottom > 0 && r.width && !ims[i].complete) wait++; }
    if (wait) return setTimeout(bootChk, 200);
    // puis attente que la page se soit posée (moteur lent au démarrage) : 2 s d'affilée sans retard notable des minuteries
    var calm = 0, last = Date.now(), idle = setInterval(function () {
      var now = Date.now(), lag = now - last - 100; last = now;
      calm = lag < 40 ? calm + 1 : 0;
      if (calm >= 20 || now - bootT0 > 25000) { clearInterval(idle); bootEnd(); }
    }, 100);
  };
  setTimeout(bootChk, 300);
  // éclairage de nuit, suivant la saison : coucher et lever du soleil à Paris calculés chaque jour (17 h en hiver, 22 h en été) ;
  // monte sur 1 h 30 après le coucher, s'efface autour du lever (calcul en heure universelle : indépendant du fuseau de la télé)
  var night = document.createElement('div'); night.id = 'tvNight'; document.body.appendChild(night);
  var nightUpd = function () {
    var now = new Date(), N = Math.floor((now - Date.UTC(now.getUTCFullYear(), 0, 0)) / 864e5), rad = Math.PI / 180, lat = 48.86 * rad, lon = 2.35;
    var dec = 23.44 * Math.sin(2 * Math.PI * (284 + N) / 365) * rad, B = 2 * Math.PI * (N - 81) / 364, eq = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);
    var H = Math.acos((Math.sin(-0.833 * rad) - Math.sin(lat) * Math.sin(dec)) / (Math.cos(lat) * Math.cos(dec))) / rad;
    var noon = 720 - 4 * lon - eq, rise = noon - 4 * H, set = noon + 4 * H, t = now.getUTCHours() * 60 + now.getUTCMinutes();
    var k = t >= set + 90 || t < rise - 30 ? 1 : t >= set ? (t - set) / 90 : t < rise + 30 ? (rise + 30 - t) / 60 : 0;
    night.style.opacity = String(Math.round(k * 0.08 * 100) / 100);
  };
  nightUpd(); setInterval(nightUpd, 60000);

  // clavier de la télé : « Terminé » (65376) valide comme OK — champ suivant du formulaire, sinon son bouton principal ;
  // « Annuler » (65385) sort du champ. (Avant tout le reste : les champs arrêtent les touches qui leur parviennent.)
  window.addEventListener('keydown', function (e) {
    var k = e.keyCode, a = document.activeElement;
    if ((k !== 65376 && k !== 65385) || !a || !/^(INPUT|TEXTAREA)$/.test(a.tagName)) return;
    e.preventDefault(); e.stopPropagation();
    if (k === 65385) { a.blur(); var n0 = a.closest('label,.row,.srow') || a.parentNode; var b0 = n0 && n0.querySelector('button'); if (b0) b0.focus(); return; }
    var box = a.closest('.sheet') || a.closest('.modal') || document.body, ins = [].slice.call(box.querySelectorAll('input:not([type=hidden]),textarea')).filter(function (x) { return x.offsetWidth; });
    var nx = ins[ins.indexOf(a) + 1]; if (nx && a.closest('.sheet') && !a.closest('.row')) { nx.focus(); return; }
    // bouton principal le plus proche du champ (ex. Déverrouiller à côté du mot de passe), sinon celui de la fenêtre
    for (var n = a.parentNode; n && n !== document.body; n = n.parentNode) { var btn = n.querySelector('.btn.primary,button[type=submit]'); if (btn && btn.offsetWidth) { a.blur(); btn.click(); return; } }
    a.blur();
  }, true);
  video.controls = false;
  var hint = document.createElement('div'); hint.id = 'tvHint';
  hint.innerHTML = '<span><kbd>▲▼</kbd>Chaînes</span><span><kbd>OK</kbd>Versions</span><span><kbd>Retour</kbd>Guide</span>'
    + '<span><i style="background:#f2c230"></i>Programme</span><span><i style="background:#3b7de0"></i>Paramètres</span>'; document.body.appendChild(hint);

  // Touches spéciales de la télécommande Samsung
  var KEYS = ['ChannelUp', 'ChannelDown', 'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward',
    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'Info', 'Guide', 'ChannelList', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  if (window.tizen && tizen.tvinputdevice) KEYS.forEach(function (k) { try { tizen.tvinputdevice.registerKey(k); } catch (e) {} });

  var SEL = 'button:not([disabled]),a[href],input,select,.ch,[tabindex]:not([tabindex="-1"])';
  // Les lignes de la liste des chaînes deviennent sélectionnables
  new MutationObserver(function () { var r = document.querySelectorAll('.ch:not([tabindex])'); for (var i = 0; i < r.length; i++) r[i].tabIndex = 0; })
    .observe(document.getElementById('rows'), { childList: true });

  function scope() {
    var m = document.querySelector('.modal.open'); if (m) return m;
    var tm = document.getElementById('trackMenu'); if (!tm.hidden) return tm;
    var qm = document.getElementById('qualMenu'); if (qm && !qm.hidden) return qm;
    var sd = document.getElementById('side'); if (sd && !sd.hidden) return sd;
    if (document.body.classList.contains('drawer') || document.body.classList.contains('tvlist')) return document.getElementById('channels');
    if (document.body.classList.contains('solo')) {          // bandeau de la chaîne, et barre de lecture (replay, film) au-dessus
      var nw = document.getElementById('now'), vb = document.getElementById('vbar');
      if (!vb || getComputedStyle(vb).display === 'none') return nw;
      return { querySelectorAll: function (q) { return Array.prototype.slice.call(vb.querySelectorAll(q)).concat(Array.prototype.slice.call(nw.querySelectorAll(q))); } };
    }
    return document;
  }
  // Éléments sélectionnables visibles, avec leur position calculée une seule fois par appui (moteur lent)
  function cands() {
    var s = scope(), l = s.querySelectorAll(SEL), o = [], H = innerHeight * 2.5;
    for (var i = 0; i < l.length; i++) { var r = l[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0 && r.bottom > -H && r.top < H) { l[i]._r = r; o.push(l[i]); } }
    return o;
  }
  function focusEl(el) { if (!el) return; el.focus({ preventScroll: true }); try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { el.scrollIntoView(false); } }
  // Touche maintenue : un déplacement par image au plus (évite l'engorgement du moteur)
  var lastMove = 0;
  function move(dir) {
    var list = cands(), cur = document.activeElement;
    if (!cur || cur === document.body || list.indexOf(cur) < 0) { focusEl(list[0]); return; }
    var a = cur.getBoundingClientRect(), best = null, bs = Infinity;
    list.forEach(function (el) {
      if (el === cur || el.contains(cur) || cur.contains(el)) return;
      var b = el._r, d, o;
      if (dir === 'right') { d = b.left - a.right; o = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)); if (b.left + 1 < a.right && b.right <= a.right) return; }
      else if (dir === 'left') { d = a.left - b.right; o = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)); if (b.right - 1 > a.left && b.left >= a.left) return; }
      else if (dir === 'down') { d = b.top - a.bottom; o = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right)); if (b.top + 1 < a.bottom && b.bottom <= a.bottom) return; }
      else { d = a.top - b.bottom; o = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right)); if (b.bottom - 1 > a.top && b.top >= a.top) return; }
      if (d < -8) return;
      var sc = Math.max(0, d) + o * 3;
      if (sc < bs) { bs = sc; best = el; }
    });
    if (best) focusEl(best);
  }

  var uiT;
  // menu des versions (HD, FHD…) ou des pistes ouvert : les flèches restent dedans, le bandeau reste affiché
  function menuOpen() { var q = document.getElementById('qualMenu'), t = document.getElementById('trackMenu'); return (q && !q.hidden) || (t && !t.hidden); }
  function qualOpen() {
    var bt = document.getElementById('qualBtn'), m = document.getElementById('qualMenu');
    showUi();
    if (!S.current || !bt || bt.hidden) return;
    focusEl(bt);
    if (m.hidden) bt.click();
    if (m.hidden) { toast('Une seule version pour cette chaîne'); return; }
    focusQual();
  }
  // diagnostic de la lecture (lecteur, image, images perdues) et essai de l'autre lecteur, quand l'image saute ou se fige
  function qualExtra(m, bt) {
    var q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null, js = LS.get('dev.engine', 'tv') === 'js';
    var eng = { native: 'lecteur de la télé', hls: 'lecteur de l\'appli (hls.js)', mpegts: 'lecteur de l\'appli (mpegts.js)' }[S.engine] || S.engine || '?';
    var info = document.createElement('div'); info.className = 'tvinfo';
    info.textContent = eng + ' · ' + video.videoWidth + '×' + video.videoHeight + (q && q.totalVideoFrames ? ' · images perdues : ' + q.droppedVideoFrames + ' sur ' + q.totalVideoFrames : '');
    var b = document.createElement('button'); b.setAttribute('data-tveng', '1');
    b.innerHTML = '<span class="ck">⇄</span><span class="q" style="min-width:0">' + (js ? 'Revenir au lecteur de la télé' : 'Essayer le lecteur de l\'appli') + '</span><span class="r">si l\'image saute ou se fige</span>';
    b.onclick = function (e) { e.stopPropagation(); LS.set('dev.engine', js ? 'tv' : 'js'); m.hidden = true; toast(js ? 'Lecteur de la télé' : 'Lecteur de l\'appli'); showUi(); focusEl(bt); if (S.current) play(S.current, S.alts); };
    m.appendChild(b); m.appendChild(info);           // placé au-dessus de la barre (CSS de la télé)
  }
  function focusQual() {
    var m = document.getElementById('qualMenu'), l = m.querySelectorAll('button'), on = l[0];
    for (var i = 0; i < l.length; i++) { var c = l[i].querySelector('.ck'); if (c && c.textContent === '\u2713') { on = l[i]; break; } }
    setTimeout(function () { focusEl(on); }, 0);
  }
  /* Ligne de temps de la télé, au-dessus des boutons : direct (émission en cours, du début à la fin, rempli jusqu'à
     maintenant), replay (l'émission entière) ou film. Gauche / droite déplacent un repère, OK y va, Retour annule. */
  var vbar = document.getElementById('vbar'), tl = document.createElement('div');
  tl.id = 'tvTl'; tl.tabIndex = 0;
  tl.innerHTML = '<span class="t t0"></span><div class="bar"><i class="av"></i><i class="pl"></i><i class="mk"></i></div><span class="t t1"></span>';
  vbar.insertBefore(tl, vbar.firstChild);
  // le choix de la version et le programme : sur la même ligne que lecture / replay / direct
  ['trackBtn', 'guideBtn'].forEach(function (id) { var e = document.getElementById(id); if (e) vbar.appendChild(e); });
  // les chaînes (le guide à gauche) : premier bouton de la barre, sélectionné à l'ouverture
  var chBtn = document.createElement('button'); chBtn.id = 'tvChBtn'; chBtn.className = 'vb'; chBtn.title = 'Chaînes';
  chBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
  chBtn.onclick = function () { openList(); };
  document.getElementById('guideBtn').onclick = function (e) { e.stopPropagation(); openGuide(); };   // programme : sélection dedans
  // sortie animée du guide des chaînes
  var hadList = false;
  new MutationObserver(function () {
    var on = document.body.classList.contains('tvlist');
    if (hadList && !on) { document.body.classList.add('tvlistout'); setTimeout(function () { document.body.classList.remove('tvlistout'); }, 210); }
    hadList = on;
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  // audio et sous-titres : le choix du lecteur en bas ; versions : étoiles atteignables à la télécommande
  new MutationObserver(function () {
    var m = document.getElementById('trackMenu'), hs = m.querySelectorAll('h4');
    for (var i = 0; i < hs.length; i++) if (/lecteur/i.test(hs[i].textContent)) { hs[i].classList.add('tveng'); var n = hs[i].nextElementSibling; while (n && n.tagName !== 'H4') { n.classList.add('tveng'); n = n.nextElementSibling; } }
  }).observe(document.getElementById('trackMenu'), { childList: true });
  // programme de la chaîne : chaque émission sélectionnable (haut / bas), OK la lance en replay quand c'est possible
  new MutationObserver(function () {
    var l = document.querySelectorAll('#side .pg:not([tabindex])'); for (var i = 0; i < l.length; i++) l[i].tabIndex = 0;
  }).observe(document.getElementById('side'), { childList: true, subtree: true });
  new MutationObserver(function () {
    var l = document.querySelectorAll('#qualMenu .qfav:not([tabindex])'); for (var i = 0; i < l.length; i++) l[i].tabIndex = 0;
  }).observe(document.getElementById('qualMenu'), { childList: true });
  vbar.insertBefore(chBtn, document.getElementById('vbPlay'));
  var scrub = null, scrubN = 0, scrubT = 0, epgP = null, epgFor = null, epgAt = 0;
  function hhmm(t) { var d = new Date(t * 1000); return d.getHours() + ':' + ('0' + d.getMinutes()).slice(-2); }
  function curProg() {                                       // émission en cours de la chaîne (guide), gardée 30 s
    var c = S.current, ch = c && (c.replayOf || c); if (!ch) return null;
    if (epgFor !== ch || Date.now() - epgAt > 30000) {
      epgFor = ch; epgAt = Date.now();
      getEpg(ch, 2).then(function (l) { if (epgFor !== ch) return; epgP = (l || []).filter(function (q) { return q.start <= Date.now() && q.end > Date.now(); })[0] || null; tlDraw(); }).catch(function () {});
    }
    return epgP && epgP.end > Date.now() ? epgP : null;
  }
  // { a, b : bornes (s), av : jusqu'où on peut aller, pos : position lue, clock : heures plutôt que durées }
  function tlModel() {
    var c = S.current, now = Date.now() / 1000; if (!c) return null;
    if (c.replayOf && c.rp) { var p = c.rp, a0 = p.start / 1000; return { a: a0, b: p.end / 1000, av: Math.min(now, p.end / 1000), pos: (c.rpSeg || p.start) / 1000 + video.currentTime, clock: true }; }
    if (c.vod) return isFinite(video.duration) && video.duration > 0 ? { a: 0, b: video.duration, av: video.duration, pos: video.currentTime } : null;
    var q = curProg(); if (!q) return null;
    var sk = video.seekable, lag = sk && sk.length ? Math.max(0, sk.end(sk.length - 1) - video.currentTime) : 0;   // retour dans le direct (réserve du lecteur)
    return { a: q.start / 1000, b: q.end / 1000, av: now, pos: now - (lag > 8 ? lag : 0), clock: true, live: true };
  }
  function tlDraw() {
    var c0 = S.current, sk0 = video.seekable, lag0 = sk0 && sk0.length ? sk0.end(sk0.length - 1) - video.currentTime : 0;
    vbar.classList.toggle('tvlive', !!(c0 && !c0.vod && !c0.replayOf && lag0 < 8));   // point rouge : seulement au direct
    var m = tlModel(); tl.style.display = m ? '' : 'none'; tl.classList.toggle('scrub', scrub !== null); if (!m) return;
    var f = function (t) { return Math.max(0, Math.min(100, (t - m.a) / ((m.b - m.a) || 1) * 100)) + '%'; }, x = scrub !== null ? scrub : m.pos;
    var lbl = function (t) { return m.clock ? hhmm(t) : fmtT(t); };
    var t0 = tl.querySelector('.t0'); t0.textContent = scrub !== null ? lbl(x) : lbl(m.a); t0.classList.toggle('on', scrub !== null); tl.querySelector('.t1').textContent = lbl(m.b);   // repère : son heure à gauche
    tl.querySelector('.av').style.width = f(m.av); tl.querySelector('.pl').style.width = f(m.pos);
    tl.querySelector('.mk').style.left = f(x);
  }
  setInterval(function () { if (document.body.classList.contains('ui')) tlDraw(); }, 500);
  function canScrub() { return !!tlModel(); }
  /* gauche / droite : 10 s ; touche maintenue : de plus en plus loin (30 s, 1 min, 5 min) ; le saut part tout seul
     0,8 s après le dernier appui (OK : tout de suite) */
  var scrubGoT = 0;
  function scrubMove(d) {
    var m = tlModel(); if (!m) return;
    var now = Date.now(); scrubN = now - scrubT < 500 ? scrubN + 1 : 0; scrubT = now;
    var st = scrubN < 3 ? 10 : scrubN < 10 ? 30 : scrubN < 20 ? 60 : 300;
    if (scrub === null) scrub = m.pos;
    scrub = Math.max(m.clock ? m.a : 0, Math.min(m.av - (m.clock ? 0 : 1), scrub + d * st));
    showUi(); if (document.activeElement !== tl) focusEl(tl); tlDraw();
    clearTimeout(scrubGoT); scrubGoT = setTimeout(function () { scrubEnd(true); }, 800);
  }
  function tvJump(d) { var m = tlModel(); if (!m) { seekBy(d); return; } scrubGo(Math.max(m.clock ? m.a : 0, Math.min(m.av, m.pos + d))); showUi(); }
  document.getElementById('vbBack').onclick = function () { tvJump(-10); };
  document.getElementById('vbFwd').onclick = function () { tvJump(10); };
  function scrubGo(t) {
    var c = S.current, m = tlModel(); if (!c || !m) return;
    if (!m.clock) { seekBy(t - video.currentTime); return; }
    var ch = c.replayOf || c, p = c.rp || curProg(), now = Date.now() / 1000, sk = video.seekable;
    if (!c.replayOf && sk && sk.length) {               // direct : dans la réserve du lecteur, saut sans relancer
      var lc = video.currentTime + (t - m.pos);
      if (lc >= sk.start(sk.length - 1) && lc <= sk.end(sk.length - 1)) { video.currentTime = lc; return; }
    }
    if (t >= now - 30 && p.end / 1000 > now) { if (c.replayOf) play(c.replayOf); return; }   // jusqu'au bout : le direct
    if (c.replayOf) {                                   // dans ce qui est déjà lu : saut direct ; sinon replay relancé à la bonne minute
      var loc = t - (c.rpSeg || p.start) / 1000;
      if (loc >= 0 && sk && sk.length && loc <= sk.end(sk.length - 1)) { video.currentTime = loc; return; }
      playReplay(ch, p, t - p.start / 1000); return;
    }
    if (!(archDays(ch) > 0)) { toast('Pas de replay sur cette chaîne'); return; }
    playReplay(ch, p, t - p.start / 1000);
  }
  function scrubEnd(go) { clearTimeout(scrubGoT); if (scrub === null) return false; var t = scrub; scrub = null; tlDraw(); if (go) scrubGo(t); showUi(); return true; }
  function showUi() {
    document.body.classList.add('ui'); clearTimeout(uiT); curProg();
    uiT = setTimeout(function () { if (menuOpen()) { showUi(); return; } scrubEnd(false); document.body.classList.remove('ui'); if (document.getElementById('now').contains(document.activeElement) || vbar.contains(document.activeElement)) document.activeElement.blur(); }, 5000);
  }
  // Paramètres simplifiés : seulement l'abonnement, le lecteur, la synchronisation et le serveur de l'abonnement
  // (refait à chaque ouverture : la page réaffiche certaines parties en remplissant les Paramètres)
  var HIDE = ['Autres listes', 'Chaînes gratuites', 'Catalogue des films et séries', 'Télécharger l\'appli', 'Appli', 'Lecteur de cet appareil',
    'Vérification des films', 'Ma médiathèque (installation et rangement)', 'VPN', 'Journal des pannes', 'Diagnostic'];
  function simpleSettings() {
    var hs = document.querySelectorAll('#plModal h3');
    for (var i = 0; i < hs.length; i++) if (HIDE.indexOf(hs[i].textContent.trim()) >= 0) {
      for (var n = hs[i]; n && (n === hs[i] || n.tagName !== 'H3'); n = n.nextElementSibling) n.style.setProperty('display', 'none', 'important');
    }
    var addBox = document.getElementById('addBox'); if (addBox) addBox.style.setProperty('display', 'none', 'important');
  }
  simpleSettings();
  var plm = document.getElementById('plModal');
  if (plm) new MutationObserver(function () { if (plm.classList.contains('open')) simpleSettings(); }).observe(plm, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true });
  // Version simplifiée : jamais Films & séries ni Agenda (pages restées d'avant, raccourcis)
  var _shv = setHomeView;
  setHomeView = function (on, mini, page) {
    if (page === 'vod' || page === 'agenda') page = undefined;
    var r = _shv(on, mini, page);
    // lecteur de l'accueil agrandi (OK dessus) : plein écran, avec le son
    if (!on && S.current) { document.body.classList.add('solo'); if (S.autoMuted) { video.muted = false; S.autoMuted = false; try { muteMark(); } catch (e) {} } showUi(); }
    return r;
  };
  // Lecture : toujours en plein écran sur la télé
  var _play = play;
  // (sauf la lecture lancée seule dans le lecteur de l'accueil au démarrage : elle y reste, sans le son)
  play = function (c, alts) { var r = _play(c, alts); if (S.autoHero) return r; document.body.classList.remove('tvlist'); document.body.classList.add('solo'); showUi(); return r; };
  // liste des chaînes par-dessus l'image (avec le programme en cours), la chaîne en cours sélectionnée
  var moved = false; window.addEventListener('keydown', function (e) { if (e.keyCode >= 37 && e.keyCode <= 40) moved = true; }, true);
  function openList() {
    moved = false;
    var b = document.body.classList; if (!S.current) return;
    b.add('solo', 'tvlist'); b.remove('ui'); renderHomeList(false);
    // (la liste peut se redessiner juste après : sélection reposée tant qu'elle n'est pas dedans)
    [60, 250, 600, 1200, 2000, 3000].forEach(function (d) { setTimeout(function () { var l = document.getElementById('homeList'); if (!b.contains('tvlist')) return;
      var on = l.querySelector('button.on,button[aria-current]'), a = document.activeElement;
      if (on ? a === on || (l.contains(a) && d > 250 && moved) : l.contains(a)) return;   // (sans écraser un déplacement déjà fait)
      focusEl(on || l.querySelector('button')); }, d); });
  }
  function openGuide() {
    if (!S.current) return; var b = document.body.classList; b.remove('tvlist'); if (b.contains('homeview')) setHomeView(false); b.add('solo'); showUi(); toggleSide(true, 'guide');
    setTimeout(function () { var g = document.getElementById('side'), on = g.querySelector('.pg.on') || g.querySelector('.pg') || g.querySelector('button,[tabindex]'); if (on && !on.hasAttribute('tabindex')) on.tabIndex = 0; focusEl(on); }, 150);
  }
  // plein écran : la chaîne en cours, depuis l'accueil
  function full() { if (!S.current) return; var b = document.body.classList; b.remove('tvlist'); setHomeView(false); b.add('solo'); showUi(); }
  // au lancement : pas d'accueil, la dernière chaîne (sinon la première) en plein écran, avec le guide (chaînes et programme en cours) par-dessus
  heroAuto = function () {};                                   // (plus de lecteur sans le son en haut de l'accueil)
  var st0 = Date.now(), stT = setInterval(function () {
    if (Date.now() - st0 > 30000) { clearInterval(stT); return; }
    if (document.querySelector('.modal.open') || !S.pl || !S.channels || !S.channels.length) return;   // abonnement pas encore là
    clearInterval(stT);
    // abonnement « Sans VPN » d'office sur la télé (pas de VPN possible) : bascule d'abord, mot de passe demandé une fois au besoin
    var bp = S.playlists.find(function (p) { return p.id === 'builtin'; });
    if (bp && !bp.si && !S.subBusy && typeof BUILTIN_MORE !== 'undefined' && BUILTIN_MORE.length && ((bp.subs && bp.subs[1]) || !LS.get('tv.subAsked', 0))) {
      LS.set('tv.subAsked', 1); stopAll(); subSwitch(1).then(tvStart, tvStart); return;
    }
    tvStart();
  }, 300);
  function tvStart() {
    if (document.querySelector('.modal.open')) return;
    if (!document.body.classList.contains('playing')) {          // (la dernière chaîne peut être affichée sans être lue : « Reprendre »)
      var l = []; try { tvLast(homeIndex()); l = S.lastList || []; } catch (e) {} if (!l.length) l = [S.current && S.channels.indexOf(S.current) >= 0 ? S.current : S.channels[0]]; play(l[0], l.slice(1)); }
    if (S.autoMuted) { video.muted = false; S.autoMuted = false; try { muteMark(); } catch (e) {} }
    openList();
  }
  // version de l'appli télé (Paramètres › Appareils) : date de construction, et page du site (à jour) ou copie livrée dans l'appli
  (function () {
    var sb = document.getElementById('syncBox'); if (!sb) return;
    var d = new Date(window.TV_BUILD || 0), local = /tv\.html$/.test(location.pathname);
    var h3 = document.createElement('h3'); h3.textContent = 'Version';
    var box = document.createElement('div'); box.className = 'dlbox';
    box.innerHTML = '<div class="srow"><div class="st"><b>Version du ' + d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' }) + ' à ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + '</b><small>'
      + (local ? 'Copie livrée avec l\'appli : le site n\'a pas répondu au lancement (ou appli trop ancienne, à réinstaller une fois).' : 'Chargée depuis le site au lancement : toujours la dernière version, rien à réinstaller.') + '</small></div><div class="sc"><button class="btn" id="tvUpd">Mettre à jour</button></div></div>';
    var at = sb.previousElementSibling && sb.previousElementSibling.tagName === 'H3' ? sb.previousElementSibling : sb;
    at.parentNode.insertBefore(h3, at); at.parentNode.insertBefore(box, at);
    // relance l'appli : le chargeur redemande la page au site (dernière version), sinon garde la copie de l'appli
    document.getElementById('tvUpd').onclick = function () { toast('Mise à jour…'); setTimeout(function () { location.href = location.href.replace(/tv\.html(\?.*)?$/, 'index.html'); }, 300); };
  })();
  // plus d'accueil : le guide (sans chaîne en cours : les Paramètres, pour l'abonnement)
  function toHome() { if (S.current) openList(); else { openModal('plModal'); setTimeout(function () { focusEl(cands()[0]); }, 100); } }
  var backT = 0;
  function back() {
    if (scrubEnd(false)) return;
    var tm = document.getElementById('trackMenu');
    if (!tm.hidden) { tm.hidden = true; focusEl(document.getElementById('trackBtn')); return; }
    var qm = document.getElementById('qualMenu');
    if (!qm.hidden) { qm.hidden = true; showUi(); focusEl(document.getElementById('qualBtn')); return; }
    if (document.querySelector('.modal.open')) { closeModals(); return; }
    if (!document.getElementById('side').hidden) { toggleSide(false); return; }
    if (document.body.classList.contains('tvlist')) { document.body.classList.remove('tvlist'); showUi(); return; }   // liste ouverte : Retour = l'image
    if (document.body.classList.contains('solo')) { openList(); return; }        // plein écran : Retour = guide des chaînes

    if (document.body.classList.contains('drawer')) { document.body.classList.remove('drawer'); return; }
    var b = document.body.classList;
    if (!b.contains('homeview') || b.contains('agenda') || b.contains('vod')) { toHome(); return; }
    if (Date.now() - backT < 2500) { try { tizen.application.getCurrentApplication().exit(); } catch (e) {} return; }
    backT = Date.now(); toast('Retour encore une fois pour quitter');
  }
  function seek(s) { if (isFinite(video.duration) && video.duration > 0) { video.currentTime = Math.max(0, Math.min(video.duration - 1, video.currentTime + s)); toast((s > 0 ? '+' : '') + s + ' s'); } }
  function playPause() { if (!S.current) return; video.paused ? video.play() : video.pause(); showUi(); }

  window.addEventListener('keydown', function (e) {
    var k = e.keyCode, b = document.body.classList, mo = menuOpen(), solo = b.contains('solo') && !b.contains('tvlist') && !mo, ui = b.contains('ui');
    if (mo) showUi();
    var typing = /^(INPUT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '') && document.activeElement.type !== 'button';
    var handled = true;
    if (k === 10009 || k === 27 || (k === 8 && !typing)) back();
    else if (k === 427) { step(1); showUi(); }
    else if (k === 428) { step(-1); showUi(); }
    else if (k === 10252 || k === 415 || k === 19) playPause();
    else if (k === 413) { video.pause(); showUi(); }
    else if (k === 412) { seekBy(-30); showUi(); }
    else if (k === 417) { seekBy(30); showUi(); }
    else if (k === 403) openList();                                                    // rouge : guide des chaînes
    else if (k === 404) full();                                                        // vert : plein écran
    else if (k === 405 || k === 458) openGuide();                                      // jaune, Guide : programme de la chaîne
    else if (k === 10073) openList();                                                  // Liste des chaînes : les chaînes
    else if (k === 406) { b.remove('solo', 'ui', 'tvlist'); openModal('plModal'); setTimeout(function () { focusEl(cands()[0]); }, 100); }   // bleu : Paramètres
    else if (k === 457) { if (S.current) { b.add('solo'); showUi(); } }              // Info : bandeau de la chaîne
    else if (solo && (k === 37 || k === 39) && canScrub() && (!ui || scrub !== null || document.activeElement === tl || document.activeElement === document.body)) scrubMove(k === 39 ? 1 : -1);
    else if (solo && k === 13 && scrub !== null) scrubEnd(true);                          // OK : va au temps choisi
    else if (solo && !ui && k === 13) {                     // OK : la barre, sur les boutons
      showUi(); tlDraw();
      focusEl(chBtn);                                       // OK : les boutons, sur « Chaînes » (gauche / droite) ; haut : la ligne de temps
    }
    else if (solo && ui && k === 13 && (document.activeElement === document.body || document.activeElement === tl)) { showUi(); focusEl(chBtn); }
    else if (solo && !ui && k >= 37 && k <= 40) {          // plein écran, bandeau caché : chaînes et avance / retour
      if (k === 38) step(1); else if (k === 40) step(-1);
      else if (S.current && S.current.vod) seekBy(k === 39 ? 10 : -10);
      showUi();
    }
    else if (k === 13 && document.activeElement && document.activeElement.id === 'qualBtn') qualOpen();
    else if (k >= 37 && k <= 40 && !(typing && (k === 37 || k === 39))) {
      if (solo) { scrubEnd(false); showUi(); }
      var now = Date.now(); if (now - lastMove > 60) { lastMove = now;
        var ae = document.activeElement, row = null;
        if (ae && document.getElementById('qualMenu').contains(ae)) {     // versions : droite = l'étoile de la ligne, gauche = la ligne
          if (k === 39 && ae.querySelector('.qfav')) { focusEl(ae.querySelector('.qfav')); row = 1; }
          else if (k === 37 && ae.classList.contains('qfav')) { focusEl(ae.closest('button')); row = 1; }
        }
        if ((k === 37 || k === 39) && ae && ae !== tl && vbar.contains(ae)) {   // barre : d'un bout à l'autre
          row = Array.prototype.filter.call(vbar.querySelectorAll('button'), function (x) { return x.getBoundingClientRect().width > 0; }).sort(function (a, b) { return a.getBoundingClientRect().left - b.getBoundingClientRect().left; });
          var ix = row.indexOf(ae);
          if (ix === 0 && k === 37) { focusEl(row[row.length - 1]); row = 1; } else if (ix === row.length - 1 && k === 39) { focusEl(row[0]); row = 1; } else row = null;
        }
        if (!row) move({ 37: 'left', 38: 'up', 39: 'right', 40: 'down' }[k]); }
    }
    else if (k === 13 && document.activeElement && document.activeElement !== document.body && document.activeElement.tagName !== 'SELECT' && !typing) {
      if (solo) showUi();                                   // OK : active l'élément sélectionné (bouton, chaîne, affiche…)
      var qmb = document.getElementById('qualMenu').contains(document.activeElement), trb = document.activeElement.id === 'trackBtn';
      document.activeElement.click();
      if (trb && !document.getElementById('trackMenu').hidden) setTimeout(function () { focusEl(document.querySelector('#trackMenu button:not(.tveng)') || document.querySelector('#trackMenu button')); }, 0);
      if (qmb) { if (document.getElementById('qualMenu').hidden) { showUi(); focusEl(document.getElementById('qualBtn')); } else if (!document.getElementById('qualMenu').contains(document.activeElement)) focusQual(); }
    }
    else {
      handled = false;
      // touche inconnue de l'appli : son numéro affiché, pour pouvoir lui donner un rôle (si la télé la laisse passer)
      if (!typing && !(k >= 48 && k <= 57) && [13, 16, 17, 18, 9, 447, 448, 449].indexOf(k) < 0) toast('Touche ' + k + ' (pas encore utilisée)');
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // Premier élément sélectionné au démarrage, et après chaque changement de page
  setTimeout(function () { focusEl(cands()[0]); }, 1200);
})();
`; }
