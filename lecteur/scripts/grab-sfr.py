# Troisième source du guide des programmes : la grille publiée par SFR (guide TV de tv.sfr.fr), un fichier public par jour pour
# près de 400 chaînes. Sert, comme la grille Canal+ (scripts/grab-canal.py), à corriger XML TV Fr pour les chaînes que Canal+ ne
# couvre pas (titres et horaires seulement). 3 fichiers par passage (hier, aujourd'hui, demain) et la liste des chaînes.
# Chaînes reconnues par leur nom (liste SFR ↔ noms du guide XML TV Fr), vérifié ensuite par build-epg.py ("check"). Identification honnête d'abord ; si SFR la refuse,
# en-têtes d'un navigateur (ce script seul, sur GitHub Actions, autorisé par le propriétaire du dépôt, comme pour Canal+).
# L'appli, elle, s'identifie toujours en « LecteurIPTV/<version> (Windows) ». En cas d'échec : fichier vide, guide fait sans.
# Repris de la méthode du projet libre iptv-org/epg (sites/tv.sfr.fr).
# Usage : python3 lecteur/scripts/grab-sfr.py guide.xml.gz > sfr.json  →  {"at": ms, "src": "SFR", "ch": {"TF1.fr": [[début s, fin s, titre, sous-titre], ...]}}
import gzip, io, json, re, sys, time, unicodedata, urllib.error, urllib.request, zlib
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

PARIS = ZoneInfo('Europe/Paris')
GUIDE = 'https://static-cdn.tv.sfr.net/data/epg/gen8/guide_web_{}.json'
CHANNELS = 'https://api.sfr.fr/service-channel/api/rest/v2/channels'
HONEST = {'User-Agent': 'lecteur-iptv-epg (+https://github.com/arthurlb4/planning)', 'Accept': 'application/json', 'Accept-Encoding': 'gzip'}
BROWSER = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
           'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'fr-FR,fr;q=0.9', 'Accept-Encoding': 'gzip, deflate',
           'Origin': 'https://tv.sfr.fr', 'Referer': 'https://tv.sfr.fr/', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors',
           'Sec-Fetch-Site': 'cross-site'}
mode = {'h': HONEST}

def get(url):
    for attempt in (0, 1):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=mode['h']), timeout=60) as r:
                b, enc = r.read(), r.headers.get('Content-Encoding', '')
            if enc == 'gzip': b = gzip.decompress(b)
            elif enc == 'deflate': b = zlib.decompress(b)
            return json.loads(b)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403) and mode['h'] is HONEST and not attempt:
                print('SFR : identification honnête refusée (' + str(e.code) + '), en-têtes de navigateur', file=sys.stderr)
                mode['h'] = BROWSER; continue
            raise

# noms SFR différents de ceux du guide
ALIAS = {'lcpanps': 'LaChaineParlementaire.fr', 'lequipe': 'LEquipe21.fr', 'rmcsportlive2': 'RMCSport2.fr', 'rmcsportlive3': 'RMCSport3.fr',
         'rmcsportlive4': 'RMCSport4.fr', 'euronewsfra': 'Euronews.fr', 'cinewesternplus': 'CineWestern.fr',
         'france3viastella': 'France3CorseViaStella.fr', 'viavosges': 'VosgesTV.fr', 'valdeloiretv': 'TVTours.fr'}

def key(s):
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower().replace('+', ' plus ').replace('&', ' et ')
    return re.sub(r'[^a-z0-9]+', '', s)

def variants(k):
    out = {k}
    for suf in ('hd', 'uhd', '4k', 'fhd', 'tv', 'france', 'fr'):
        if k.endswith(suf) and len(k) > len(suf) + 2: out.add(k[:-len(suf)])
    return out

def tsec(v):
    if isinstance(v, (int, float)) or (isinstance(v, str) and v.isdigit()):
        v = int(v); return v // 1000 if v > 10**11 else v
    return int(datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp())

def find(o, pred, out):
    if isinstance(o, dict):
        if pred(o): out.append(o)
        for v in o.values(): find(v, pred, out)
    elif isinstance(o, list):
        for v in o: find(v, pred, out)
    return out

def main():
    # noms du guide XML TV Fr : nom affiché et identifiant
    names = {}
    for _, el in ET.iterparse(io.BytesIO(gzip.decompress(open(sys.argv[1], 'rb').read())), events=('end',)):
        if el.tag == 'channel':
            cid = el.get('id'); names.setdefault(key(cid.rsplit('.', 1)[0]), cid)
            for d in el.findall('display-name'): names.setdefault(key(d.text), cid)
        if el.tag in ('channel', 'programme'): el.clear()
    out = {}
    try:
        chans = find(get(CHANNELS), lambda d: 'epg_id' in d and 'nom_chaine' in d, [])
    except Exception as e:
        chans = []; print('SFR : liste des chaînes refusée (' + str(e) + '), guide fait sans', file=sys.stderr)
    sid2cid, miss = {}, []
    names.update(ALIAS)
    for c in chans:
        n = re.sub(r'\s*(\(.*\)|/.*)$', '', c['nom_chaine'])          # « TVPI (TV Biarritz) », « Pink TV / Pink X »
        m = next((names[v] for v in variants(key(n)) if v in names), None)
        if m and m not in sid2cid.values(): sid2cid[str(c['epg_id'])] = m
        elif not m: miss.append(c['nom_chaine'])
    print('SFR :', len(chans), 'chaînes dans la liste,', len(sid2cid), 'reconnues dans le guide ; non reconnues :', ', '.join(miss[:60]), file=sys.stderr)
    items, ko, shown = {}, 0, False
    today = datetime.now(PARIS).date()
    for d in ((today + timedelta(days=i)).strftime('%Y%m%d') for i in (-1, 0, 1)) if sid2cid else []:
        try: j = get(GUIDE.format(d))
        except Exception as e: ko += 1; print('SFR : grille du', d, 'indisponible (' + str(e) + ')', file=sys.stderr); continue
        epg = (j.get('data') or {}).get('epg') or j.get('epg') or {}
        for sid, l in epg.items():
            if sid in sid2cid and isinstance(l, list):
                if not shown and l: print('SFR : exemple', {k: l[0].get(k) for k in ('startDate', 'endDate', 'title', 'subTitle')}, file=sys.stderr); shown = True
                items.setdefault(sid2cid[sid], []).extend(l)
        time.sleep(1)
    for cid, l in items.items():
        p = {}
        for it in l:
            try: a, b = tsec(it['startDate']), tsec(it['endDate'])
            except Exception: continue
            t = (it.get('title') or '').strip()
            if t and b > a: p[a] = [a, b, t, (it.get('subTitle') or '').strip()]
        if p: out[cid] = sorted(p.values())
    print('SFR :', len(out), 'chaînes,', ko, 'jours en échec', file=sys.stderr)
    json.dump({'at': int(time.time() * 1000), 'src': 'SFR', 'check': 1, 'ch': out}, sys.stdout, ensure_ascii=False, separators=(',', ':'))

if __name__ == '__main__':
    main()
