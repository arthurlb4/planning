# Guide des programmes du lecteur IPTV : à partir du guide TV libre XML TV Fr (https://xmltvfr.fr, ~400 chaînes accessibles
# en France), garde pour chaque chaîne les programmes de 2 h avant à 30 h après maintenant, en JSON compact.
# Plus complet que le guide du serveur de l'abonnement (souvent vide ou limité au titre).
# Usage : python3 lecteur/scripts/build-epg.py fichier.xml.gz [canal.json] [sfr.json] [--past=historique.json] > epg.json
#   sfr.json (facultatif, scripts/grab-sfr.py) : grille publiée par SFR, même rôle pour les chaînes que Canal+ ne couvre pas.
#   canal.json (facultatif, scripts/grab-canal.py) : grille publiée par Canal+ pour une centaine de grandes chaînes. Quand elle
#   est là, elle fait foi pour les titres et les horaires de ces chaînes ; XML TV Fr y ajoute résumés, images et thèmes.
#   {"at": ms, "src": "...", "ch": {"TF1.fr": [[début s, fin s, titre, sous-titre, résumé, image, thème], ...]}, "k": {"tf1": "TF1.fr", ...}}
# image : numéro d'image SFR (le plus courant, adresse recomposée par la page) ou adresse complète, '' sinon ;
# thème : F film, S série, J jeunesse, P sport, I info, D documentaire, E divertissement, M magazine, X adultes, '' autre
# "past" (si un 4e fichier est donné, historique gardé d'un passage à l'autre) : programmes des 8 derniers jours des grandes
#   chaînes, même forme que "ch", hors films, séries, jeunesse et nuit (onglet Replay de l'appli).
# "k" : noms simplifiés (identifiant du guide et nom affiché) → identifiant, pour retrouver la chaîne d'une liste IPTV.
import gzip, io, json, re, sys, time, unicodedata
import xml.etree.ElementTree as ET
from datetime import datetime
from zoneinfo import ZoneInfo

PARIS = ZoneInfo('Europe/Paris')
def day(t):  # jour (heure de Paris) d'un début d'émission en secondes
    return datetime.fromtimestamp(t, PARIS).strftime('%Y%m%d')

# Jours recopiés : la source remplit parfois un jour qui lui manque avec la grille d'un autre (ex. Canal+ : le GP d'Abu Dhabi et
# Tottenham–Arsenal du dimanche annoncés aussi le lundi, aux mêmes heures). Repérés quand au moins 80 % des émissions du jour
# (heure, titre, sous-titre, résumé identiques) figurent déjà un jour d'avant, dont au moins 3 films ou sports avec résumé
# (ils ne repassent pas à la même heure le lendemain ; les chaînes à grille répétitive, info, musique, ne sont pas touchées).
# Ces jours sont retirés : plus de programme affiché plutôt qu'un faux.
EVT = re.compile(r'film|metrage|western|comedie|drame|suspense|policier|sport|foot|rugby|tennis|basket|automobil|formule|cyclisme|handball')
def copied_days(sigs):
    bad = set()
    for cid, dd in sigs.items():
        ks = sorted(dd)
        for i, d in enumerate(ks):
            cur = dd[d]
            if len(cur) < 6: continue
            for j in range(i):
                prev = {x for x, _ in dd[ks[j]]}; m = [(x, e) for x, e in cur if x in prev]
                if len(m) / len(cur) >= 0.8 and sum(1 for x, e in m if e and x[3]) >= 3: bad.add((cid, d)); break
    return bad

def key(s):
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower().replace('+', ' plus ')
    return re.sub(r'[^a-z0-9]+', '', s)

# Noms d'usage différents de ceux du guide
ALIAS = {'lequipe': 'LEquipe21.fr', 'lequipetv': 'LEquipe21.fr', 'lachainelequipe': 'LEquipe21.fr', 'tfx': 'NT1.fr', 'rmclife': 'Cherie25.fr',
         'cherie25': 'Cherie25.fr', 'lcp': 'LaChaineParlementaire.fr', 'lcpan': 'LaChaineParlementaire.fr', 'franceinfo': 'FranceInfo.fr',
         'bfmtv': 'BFMTV.fr', 'dazn': 'DAZN.fr', 'dazn1': 'DAZN.fr'}

SFR = re.compile(r'^https?://static-cdn\.tv\.sfr\.net/data/img/pl/\d/\d/\d/(\d+)\.jpg$')
THEMES = [('X', r'porno|adulte'), ('J', r'anim|dessin|jeunesse|enfant'), ('S', r'^ser|serie|fiction|drama'),
          ('F', r'film|metrage|western|comedie|drame|suspense|policier'),
          ('P', r'sport|foot|rugby|tennis|golf|basket|boxe|combat|cyclisme|automobil|moto|equestre|martiaux|aerobic|poker|mecanique|handball|ski|athletisme|natation|volley'),
          ('I', r'journal|info|actualit|meteo|debat|politique|interview|economie'),
          ('D', r'documentaire|^doc|decouverte|nature|animalier|histoire|science|voyage'),
          ('E', r'divertissement|jeu|realite|variete|humour|spectacle|concert|musique|musical|clips'),
          ('M', r'magazine|^mag|emission')]

def theme(cats):
    for c in cats:
        k = unicodedata.normalize('NFKD', c or '').encode('ascii', 'ignore').decode().lower().strip()
        for t, rx in THEMES:
            if re.search(rx, k): return t
    return ''

def icon(el):
    i = el.find('icon'); src = (i.get('src') if i is not None else '') or ''
    m = SFR.match(src)
    return int(m.group(1)) if m else (src if src.startswith('https://') else '')

# Images en largeur (16/9) : sources qui livrent toujours ce format. L'image d'une émission qui vient de SFR (parfois une
# affiche en hauteur) ou qui n'en a pas est remplacée par l'image en largeur de la même émission ailleurs dans le guide
# (même chaîne d'abord, puis une autre chaîne pour un titre assez précis).
WIDE = [r'^https://img\d\.oqee\.net/pictures/\d+/wide', r'^https://focus\.telerama\.fr/\d+x\d+/', r'^https://thumb\.canalplus\.pro/http/unsafe/640x360/',
        r'^https://www\.programme-tv\.net/imgre/fit/.*/640x360/']
SURE = 2                                             # rangs 0 à 2 : toujours en 16/9
def wide_rank(src):
    for i, rx in enumerate(WIDE):
        if isinstance(src, str) and re.search(rx, src): return i
    return None

def tkey(t):
    return key(re.sub(r'\s*[-:(].*$', '', t or '')) or key(t)

# Grille sans vrai programme : un même titre sur la moitié du temps, en longs blocs (3 h en moyenne) : « Programme national »,
# nom de la chaîne, « Fin des programmes »… (un journal ou des clips qui reviennent souvent, en blocs courts, ne comptent pas)
def filler(l):
    span, n = {}, {}
    for p in l: k = tkey(p[2]); span[k] = span.get(k, 0) + p[1] - p[0]; n[k] = n.get(k, 0) + 1
    if not span: return False
    k = max(span, key=span.get)
    return span[k] * 2 >= sum(span.values()) and span[k] / n[k] >= 3 * 3600 and next(p[2] for p in l if tkey(p[2]) == k)

# Programmes passés des grandes chaînes (onglet Replay) : le guide n'en garde que 2 h ; chaque passage enregistre toute sa fenêtre
# dans un fichier d'historique, complété par ce que XML TV Fr a encore des jours passés, et en ressort ce qui est terminé.
PAST_CH = ['tf1', 'france2', 'france3', 'm6', 'canalplus', 'france5', 'tmc', 'w9', 'tfx', 'arte', 'parispremiere', 'lequipe', 'bfmtv', 'cnews', 'lci']
PAST_DAYS = 8
def past_programmes(path, ch, k, old, bad, now):
    try: hist = json.load(open(path))
    except Exception: hist = {}
    lo, out, keep = now - PAST_DAYS * 86400, {}, {}
    for name in PAST_CH:
        cid = k.get(name)
        if not cid: continue
        cur = ch.get(cid, []); first = cur[0][0] if cur else now
        have = [p for p in hist.get(cid, []) if lo <= p[0] and p[1] <= first + 60]
        # jours d'avant l'historique (premier passage, passages manqués) : XML TV Fr, sans chevaucher ce qui est déjà gardé
        have += [p for p in old.get(cid, []) if lo <= p[0] and p[1] <= first + 60 and (cid, day(p[0])) not in bad and not any(p[0] < q[1] and p[1] > q[0] for q in have)]
        l = sorted(have + cur, key=lambda p: p[0]); keep[cid] = l
        sel = [p for p in l if p[1] <= now and p[1] - p[0] >= 900 and p[6] not in ('F', 'S', 'J', 'X') and not 1 <= datetime.fromtimestamp(p[0], PARIS).hour < 6]
        out[cid] = [p[:4] + [p[4][:160], p[5], p[6]] for p in sel]
    json.dump(keep, open(path, 'w'), ensure_ascii=False, separators=(',', ':'))
    print('replay :', ', '.join(f"{c} {len(l)}" + (' (depuis ' + day(l[0][0]) + ')' if l else '') for c, l in out.items()), file=sys.stderr)
    return out

def ts(v):
    return int(datetime.strptime(v, '%Y%m%d%H%M%S %z').timestamp())

def main():
    files = [a for a in sys.argv[2:] if not a.startswith('--')]
    past_file = next((a[7:] for a in sys.argv[2:] if a.startswith('--past=')), '')
    raw = open(sys.argv[1], 'rb').read()
    now = int(time.time())
    lo, hi = now - 2 * 3600, now + 30 * 3600
    names, ch, wide, sigs, old_days = {}, {}, {}, {}, {}
    for _, el in ET.iterparse(io.BytesIO(gzip.decompress(raw)), events=('end',)):
        if el.tag == 'channel':
            names[el.get('id')] = (el.findtext('display-name') or '').strip(); el.clear(); continue
        if el.tag != 'programme': continue
        cid = el.get('channel', '')
        try: start, end = ts(el.get('start')), ts(el.get('stop'))
        except Exception: el.clear(); continue
        title = (el.findtext('title') or '').strip()
        cats = [c.text for c in el.findall('category')]
        sigs.setdefault(cid, {}).setdefault(day(start), []).append(((datetime.fromtimestamp(start, PARIS).strftime('%H%M'), title, (el.findtext('sub-title') or '').strip(), (el.findtext('desc') or '').strip()[:120]),
            bool(EVT.search(unicodedata.normalize('NFKD', ' '.join(c or '' for c in cats)).encode('ascii', 'ignore').decode().lower()))))
        if end < lo or start > hi:                   # hors de la fenêtre : seulement pour les images en largeur
            src = icon(el); r = wide_rank(src)
            if r is not None and title:
                for k2 in ((cid, tkey(title)), ('*', tkey(title))):
                    if k2 not in wide or r < wide[k2][0]: wide[k2] = (r, src)
            if past_file and title and now - PAST_DAYS * 86400 <= start and end < lo:
                old_days.setdefault(cid, []).append([start, end, title, (el.findtext('sub-title') or '').strip(), re.sub(r'\s+', ' ', (el.findtext('desc') or '').strip())[:300], src, theme(cats)])
            el.clear(); continue
        sub = (el.findtext('sub-title') or '').strip()
        desc = re.sub(r'\s+', ' ', (el.findtext('desc') or '').strip())
        img, th = icon(el), theme(cats)
        el.clear()
        if not title: continue
        if len(desc) > 300: desc = desc[:297].rsplit(' ', 1)[0] + '…'
        r = wide_rank(img)
        if r is not None:
            for k2 in ((cid, tkey(title)), ('*', tkey(title))):
                if k2 not in wide or r < wide[k2][0]: wide[k2] = (r, img)
        ch.setdefault(cid, []).append([start, end, title, sub, desc, img, th])
    bad = copied_days(sigs); drop = 0
    for cid in list(ch):
        n0 = len(ch[cid]); ch[cid] = [p for p in ch[cid] if (cid, day(p[0])) not in bad]; drop += n0 - len(ch[cid])
        if not ch[cid]: del ch[cid]
    print('jours recopiés écartés :', len(bad), '(' + str(drop) + ' émissions dans la fenêtre) —', ', '.join(sorted(c + ' ' + d for c, d in bad if not c.startswith('Eurosport360'))[:40]), file=sys.stderr)
    # Autres sources (Canal+, puis SFR), par ordre de priorité : la première qui couvre une chaîne fait foi pour elle ; résumé,
    # image et thème repris de XML TV Fr pour la même émission (même titre à 20 min près) ; au-delà de la fin de sa grille, la
    # suite de XML TV Fr
    taken = set()
    for f in files:
        try: j = json.load(open(f)); cp, src, check = j.get('ch', {}), j.get('src', 'Canal+'), j.get('check')
        except Exception as e: print('grille', f, 'illisible :', e, file=sys.stderr); continue
        used, diff, skip = 0, [], []
        for cid, l2 in cp.items():
            if cid in taken: continue
            l2 = [p for p in l2 if p[1] >= lo and p[0] <= hi]
            if len(l2) < 3: continue
            old = ch.get(cid, [])
            f2 = filler(l2)
            if f2: skip.append(cid + ' (bouche-trou « ' + f2 + ' »)'); continue
            # chaîne reconnue par son nom (source « check ») : gardée seulement si assez d'émissions communes avec XML TV Fr
            if check and len(old) >= 6 and not filler(old):
                common = sum(1 for p in l2 if any(abs(q[0] - p[0]) <= 1200 and tkey(q[2]) == tkey(p[2]) for q in old))
                if common < 0.2 * len(l2): skip.append(cid + ' (autre chaîne ?)'); continue
            cur = lambda l: next((p[2] for p in l if p[0] <= now < p[1]), '')
            if cur(old) and cur(l2) and tkey(cur(old)) != tkey(cur(l2)): diff.append(cid + ' : « ' + cur(old) + ' » → « ' + cur(l2) + ' »')
            new = []
            for a, b, t, st in l2:
                m = next((p for p in old if abs(p[0] - a) <= 1200 and tkey(p[2]) == tkey(t)), None)
                new.append([a, b, t, st or (m[3] if m else ''), m[4] if m else '', m[5] if m else '', m[6] if m else ''])
            end = new[-1][1]
            ch[cid] = new + [p for p in old if p[0] >= end]; used += 1; taken.add(cid)
        print('grille', src, 'retenue pour', used, 'chaînes ; émission en cours différente de XML TV Fr pour', len(diff), file=sys.stderr)
        if skip: print('  écartées :', ', '.join(skip), file=sys.stderr)
        for x in diff[:40]: print('  ' + x, file=sys.stderr)
    swapped = 0
    for cid, l in ch.items():
        l.sort(key=lambda p: p[0])
        for p in l:
            # sûres (toujours recadrées en 16/9) : Free, Télérama, Canal+ ; les autres (SFR, Télé-Loisirs « fit » qui garde
            # la forme d'origine, sources belges) remplacées par une image sûre de la même émission quand il y en a une
            r0 = wide_rank(p[5])
            if r0 is not None and r0 <= SURE: continue
            t = tkey(p[2]); w = wide.get((cid, t)) or (len(t) >= 10 and wide.get(('*', t)))
            if w and (r0 is None or w[0] < r0): p[5] = w[1]; swapped += 1
    print('images en largeur trouvées pour', swapped, 'émissions', file=sys.stderr)
    k = {}
    for cid in ch:                                   # identifiant d'abord (« France2.fr » → france2), puis nom affiché
        base = re.sub(r'\.[a-z]{2}$', '', cid)
        if cid.endswith('.fr') or key(base) not in k: k[key(base)] = cid
    for cid in ch:
        n = key(names.get(cid, ''))
        if n and n not in k and cid.endswith('.fr'): k[n] = cid
    for a, cid in ALIAS.items():
        if cid in ch: k[a] = cid
    past = {}
    if past_file:
        try: past = past_programmes(past_file, ch, k, old_days, bad, now)
        except Exception as e: print('replay : historique impossible :', e, file=sys.stderr)   # le guide passe avant
    json.dump({'at': now * 1000, 'src': 'XML TV Fr (xmltvfr.fr)', 'ch': ch, 'k': k, 'past': past}, sys.stdout, ensure_ascii=False, separators=(',', ':'))

if __name__ == '__main__':
    main()
