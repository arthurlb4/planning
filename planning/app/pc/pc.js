// Version PC : sa propre mécanique (ni glisser, ni bande de mois, ni fenêtres par-dessus, ni voile).
// Les calculs (../core.js) et le contenu des pages (../ui.js) sont partagés avec la version iPhone ; ce fichier remplace
// pour le PC les fonctions de navigation faites pour le doigt.
if(innerWidth<=720)location.replace('../'+location.search+location.hash);
window.addEventListener('resize',function(){if(innerWidth<=720)location.replace('../'+location.search+location.hash);});

// fondu glissé sur place (le contenu change d'un coup, sans second calendrier à côté)
function _pcFade(el,d){if(el&&el.animate)el.animate([{opacity:.25,transform:d?'translateX('+(d*22)+'px)':'scale(.985)'},{opacity:1,transform:'none'}],{duration:200,easing:'cubic-bezier(.25,.8,.25,1)'});}
function _pcMonth(y,m,d){curY=y;curM=m;window._titleDir=d||0;_calNavDir=d||0;render();_pcFade(document.querySelector('#month-view .cal-wrap'),d);_pcPanelMonth();}
// Rendus, Congés, Contrôle ouverts dans le panneau : ils suivent le mois du calendrier
function _pcPanelMonth(){if(window._pcSyncing)return;
  // Variables du mois (Suivi) : rouvertes au mois du calendrier, sur le même onglet
  if(document.querySelector('#modal-root #mtp-bar')){var b0=document.getElementById('pc-body'),y0=b0?b0.scrollTop:0;window._pcSyncing=1;try{openMergedMoisModal(curY*12+curM,window._mtShown||0);}finally{window._pcSyncing=0;}if(b0)b0.scrollTop=y0;return;}
  if(!document.querySelector('#modal-root #rcc-wrap'))return;window._rgYM=null;var b=document.getElementById('pc-body'),y=b?b.scrollTop:0;
  window._pcSyncing=1;try{openMergedRenduCgModal(6,window._rcgShown!=null?window._rcgShown:0);}finally{window._pcSyncing=0;}if(b)b.scrollTop=y;}
// … et leurs flèches de mois font suivre le calendrier
(function(){var f=window._rgStep;if(typeof f!=='function')return;window._rgStep=function(d){f(d);var ym=window._rgYM;if(ym==null||ym===curY*12+curM)return;
  var dir=ym>curY*12+curM?1:-1;window._pcSyncing=1;try{curY=Math.floor(ym/12);curM=ym%12;window._titleDir=dir;_calNavDir=dir;render();_pcFade(document.querySelector('#month-view .cal-wrap'),dir);}finally{window._pcSyncing=0;}};})();

function navDir(d){
  if(annualOpen){curY+=d;renderAnnual();window._titleDir=d;_setTitle(document.getElementById('mtit'),String(curY));_pcFade(document.getElementById('ann-grid'),d);return;}
  var m=curM+d,y=curY;if(m<0){m=11;y--;}if(m>11){m=0;y++;}_pcMonth(y,m,d);}
window._calSlideTo=function(y,m,d){_pcMonth(y,m,d);};
function _calVeil(cb){cb();_pcFade(annualOpen?document.getElementById('ann-wrap'):document.getElementById('month-view'),0);}
function goToday(){var y=NOW.getFullYear(),m=NOW.getMonth();
  if(annualOpen){_calVeil(function(){curY=y;curM=m;_showMonthView();render();});return;}
  if(curY===y&&curM===m)return;_pcMonth(y,m,(curY*12+curM)>TODAY_YM?-1:1);}

// les pages s'affichent dans le panneau : pas de page figée en arrière-plan
function _lockBodyScroll(){document.body.classList.add('modal-open');}
function _unlockBodyScroll(){document.body.classList.remove('modal-open');}

// onglets du panneau : Soldes (colonne de l'accueil), Poser (mode pose sur le calendrier), Contrôle, Rendus, Congés
function pcTab(p){if(window._pcStash){window._pcStash=null;var og=document.getElementById('pc-ghost');if(og)og.remove();}
  if(p==='pose'){if(window._PM){pcSync();return;}else{if(document.querySelector('#modal-root .overlay'))pcTab('home');_pmStart(null);}pcSync();return;}
  if(window._PM)_pmEnd(); // un autre onglet ferme le mode pose
  window._navReset=p!=='home'; // page d'onglet : bas de la pile de navigation
  if(p==='home'){if(document.querySelector('#modal-root .overlay')){window._modalBack=null;closeModal();if(document.querySelector('#modal-root .overlay')){document.getElementById('modal-root').innerHTML='';_unlockBodyScroll();}}}
  else if(p==='suivi')openMergedRenduCgModal(6,2);
  else if(p==='rendus')openMergedRenduCgModal(6,0);
  else if(p==='conges')openMergedRenduCgModal(6,1);
  else if(p==='paie'){window._svM=null;window._svPay=null;openBulletinsCal(curY);}
  else if(p==='set')openSettingsModal(window._stLast||0);
  pcSync();var b=document.getElementById('pc-body');if(b)b.scrollTop=0;}
// onglet allumé : celui de la page affichée (aucun pour une autre page : fiche du jour, Modifier, Échanges…)
function pcSync(){if(window._pcStash&&!document.querySelector('#modal-root #stc-0')){_pcUnstash();if(window._pcStash)return;}var ov=document.querySelector('#modal-root .overlay'),p='home';
  if(ov)p=ov.querySelector('#rcc-wrap')?({2:'suivi',0:'rendus',1:'conges'}[window._rcgShown]||'suivi'):ov.querySelector('#stc-0')?'set':ov.querySelector('#sv-sal')?'paie':'';
  if(window._PM)p='pose';document.body.classList.toggle('pc-set',!!(ov&&ov.querySelector('#stc-0')));
  if(window._pcStash&&document.body.classList.contains('pc-set'))p=window._pcStash.t; // réglages ouverts par-dessus une page : son onglet reste allumé
  document.querySelectorAll('#pc-tabs button').forEach(function(b){b.classList.toggle('on',b.dataset.p===p);});
  // onglet Paie et page Variables : pastilles des variables (primes, panier, heures sup, nuit) sur le calendrier
  var pp=p==='paie'||!!(ov&&ov.querySelector('#mtp-bar'));if(pp!==document.body.classList.contains('pc-paie')){document.body.classList.toggle('pc-paie',pp);if(window._payPaint)_payPaint(pp,true);}
  // onglet Congés : pastilles des congés et des rendus, comme en mode pose
  var pg=p==='conges';if(pg!==document.body.classList.contains('pc-cg')){document.body.classList.toggle('pc-cg',pg);if(window._cgBdPaint)_cgBdPaint(pg,true);}}
// Réglages : menu déroulant sous le bouton de l'en-tête (un second appui, Échap ou un clic à côté le ferme)
// la page affichée (Paie, Contrôle…) est mise de côté pendant les réglages, puis remise telle quelle : l'onglet ne change pas
// fermeture du menu : il se replie, puis la page dessous reprend sa place
function pcSetClose(){var ov=document.querySelector('#modal-root .overlay');if(!ov||!document.body.classList.contains('pc-set'))return;if(ov.classList.contains('pc-up'))return;ov.classList.add('pc-up');
  setTimeout(function(){if(document.body.classList.contains('pc-set')&&ov.isConnected){closeModal();pcSync();}},150);}
function pcSettings(){if(document.body.classList.contains('pc-set')){pcSetClose();return;}
  var mr=document.getElementById('modal-root'),on=document.querySelector('#pc-tabs button.on');window._pcStash=null;
  var og=document.getElementById('pc-ghost');if(og)og.remove();
  if(mr&&mr.querySelector('.overlay')){var n=[].slice.call(mr.childNodes),g=document.createElement('div');g.id='pc-ghost';g.setAttribute('aria-hidden','true');g.inert=true;
    window._pcStash={n:n,nav:_NAV.slice(),t:on?on.dataset.p:''};mr.innerHTML='';n.forEach(function(x){g.appendChild(x);});mr.parentNode.insertBefore(g,mr);}
  openSettingsModal(window._stLast||0);pcSync();}
// page mise de côté : remise dès que les réglages sont partis (fermés), abandonnée si une autre page les a remplacés
function _pcUnstash(){var st=window._pcStash,mr=document.getElementById('modal-root');if(!st||!mr||mr.querySelector('#stc-0'))return;
  window._pcStash=null;var og=document.getElementById('pc-ghost');if(og)og.remove();
  if(!mr.querySelector('.overlay')){mr.innerHTML='';st.n.forEach(function(x){mr.appendChild(x);[].forEach.call(x.querySelectorAll?x.querySelectorAll('.sheet'):[],function(e){e.style.setProperty('animation','none','important');});});_NAV=st.nav;if(!document.body.classList.contains('modal-open'))_lockBodyScroll();pcSync();}}
(function(){var c0=window.closeModal;if(typeof c0!=='function')return;
  window.closeModal=function(){var r=c0.apply(this,arguments);_pcUnstash();return r;};})();
document.addEventListener('mousedown',function(e){if(!document.body.classList.contains('pc-set'))return;var t=e.target;
  if(t.closest&&(t.closest('#modal-root .overlay .sheet')||t.closest('#pc-set-btn')||t.closest('#ask')||t.closest('#lp-menu')))return;pcSetClose();},true);
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&document.body.classList.contains('pc-set')&&!document.getElementById('ask')){e.stopPropagation();e.preventDefault();pcSetClose();}},true);
(function(){var r=document.getElementById('modal-root');if(r&&window.MutationObserver)new MutationObserver(function(){pcSync();}).observe(r,{childList:true,subtree:true});
  var t0=window.rcgTab;if(typeof t0==='function')window.rcgTab=function(){var x=t0.apply(this,arguments);pcSync();return x;};})();

// colonne toujours à droite ; le calendrier (ou la grille de l'année) prend la plus grande taille qui tient en hauteur
function _checkSideBelow(){var l=document.querySelector('.layout');if(l)l.classList.remove('side-below');}
function _fitCalendar(){var col=document.querySelector('.cal-col'),mv=document.getElementById('month-view'),mb=document.querySelector('.mbar'),aw=document.getElementById('ann-wrap');if(!col||!mv)return;
  var W=col.clientWidth,avail=col.clientHeight-(mb?mb.offsetHeight:0)-8,cw=mv.querySelector('.cal-wrap');
  [mv,mb,aw].forEach(function(e){if(e)e.style.width='';});
  if(!cw||!cw.offsetHeight||annualOpen){[mv,mb,aw].forEach(function(e){if(e)e.style.width=W+'px';});return;}
  // deux passes : la hauteur ne suit pas tout à fait la largeur (en-tête des jours, marges)
  // hauteur mesurée à deux largeurs : elle suit la largeur en ligne droite (cases carrées + en-tête fixe) → largeur exacte qui remplit la hauteur
  var hAt=function(x){mv.style.width=x+'px';return cw.offsetHeight;},w1=W,h1=hAt(w1),w2=Math.max(300,Math.round(W*0.6)),h2=hAt(w2),w=W;
  if(h1&&h2&&h1!==h2){var sl=(h1-h2)/(w1-w2);w=Math.floor(w2+(avail-h2)/sl);}else if(h1)w=Math.floor(W*avail/h1);
  w=Math.max(420,Math.min(W,w));mv.style.width=w+'px';
  for(var n=0;n<30&&w>420&&cw.offsetHeight>avail;n++){w-=2;mv.style.width=w+'px';} // arrondis : jamais plus haut que la place
  [mv,mb,aw].forEach(function(e){if(e)e.style.width=w+'px';});}
window.addEventListener('resize',function(){_fitCalendar();});
document.addEventListener('DOMContentLoaded',function(){_checkSideBelow();setTimeout(_fitCalendar,50);});

// Sirhius : menu sous le bouton — depuis le réseau de Radio France (intranet) ou de l'extérieur
function pcSirhius(btn){_haptic();if(document.getElementById('lp-menu'))return _closeDayMenu();
  var it=function(ic,lbl,sub,url){return '<button onclick="_closeDayMenu();openExternalUrl(\''+url+'\',true)"><i class="ti '+ic+'" style="color:var(--cet)"></i><span>'+lbl+'<span style="display:block;font-size:11px;color:var(--text3);font-weight:400">'+sub+'</span></span></button>';};
  var veil=document.createElement('div');veil.id='lp-veil';veil.addEventListener('click',function(e){e.stopPropagation();_closeDayMenu();});
  var m=document.createElement('div');m.id='lp-menu';
  m.innerHTML=it('ti-building','Depuis Radio France','réseau interne','https://sirhius-radiofrance.intranet-soprahronline.com/')+it('ti-world','Hors Radio France','depuis l’extérieur','https://sirhius-radiofrance.soprahronline.com/');
  document.body.appendChild(veil);document.body.appendChild(m);
  var r=btn.getBoundingClientRect();m.style.top=(r.bottom+6)+'px';m.style.left=Math.max(12,Math.min(innerWidth-m.offsetWidth-12,r.left))+'px';m.style.transformOrigin='top left';
  requestAnimationFrame(function(){veil.classList.add('on');m.classList.add('on');});}

// barre d'onglets : si un nom ne tient plus (police ronde plus large, colonne étroite), les icônes disparaissent
(function(){function fit(){var n=document.getElementById('pc-tabs');if(!n)return;n.classList.remove('no-ic');
  if([].some.call(n.children,function(b){return b.scrollWidth>b.clientWidth+1;}))n.classList.add('no-ic');}
  window.addEventListener('resize',fit);if(document.fonts&&document.fonts.ready)document.fonts.ready.then(fit);setTimeout(fit,0);setTimeout(fit,800);})();
