# Deuxième source du guide des programmes : la grille publiée par Canal+ (celle du guide TV de canalplus.com), pour une centaine
# de grandes chaînes (TNT, Canal+, beIN, RMC Sport, Eurosport…). Sert à corriger XML TV Fr, qui recopie parfois la grille d'un
# autre jour (scripts/build-epg.py). Une seule demande par chaîne et par jour (titres et horaires seulement : les résumés et les
# images viennent de XML TV Fr). Canal+ refuse (403) les clients qui ne se présentent pas comme un navigateur :
# ce script seul, exécuté sur GitHub Actions, emploie donc les en-têtes d'un navigateur, comme iptv-org/epg (autorisé par
# le propriétaire du dépôt). L'appli, elle, s'identifie toujours en « LecteurIPTV/<version> (Windows) ». En cas d'échec : fichier vide, le guide se fait sans.
# Repris de la méthode du projet libre iptv-org/epg (sites/canalplus.com).
# Usage : python3 lecteur/scripts/grab-canal.py > canal.json   →   {"at": ms, "ch": {"TF1.fr": [[début s, fin s, titre, sous-titre], ...]}}
import gzip, json, sys, time, urllib.request, zlib

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
API = 'https://hodor.canalplus.pro/api/v2/mycanal'
# identifiant du guide XML TV Fr → numéro de la chaîne chez Canal+ (liste canalplus.com_fr d'iptv-org/epg)
CH = {"6ter.fr": "521", "AB1.fr": "611", "Action.fr": "504", "Animaux.fr": "503", "Arte.fr": "154", "BFMBusiness.fr": "645",
      "BFMTV.fr": "633", "CNews.fr": "480", "CStar.fr": "513", "CanalJ.fr": "525", "CanalPlus.fr": "301",
      "CanalPlusDocs.fr": "899", "CanalPlusFoot.fr": "19", "CanalPlusGrandEcran.fr": "900", "CanalPlusKIDS.fr": "259",
      "CanalPlusPremierLeague.fr": "815", "CanalPlusSeries.fr": "481", "CanalPlusSport.fr": "177", "CanalPlusSport360.fr": "83",
      "CinePlusClassic.fr": "531", "CinePlusClub.fr": "532", "CinePlusEmotion.fr": "396", "CinePlusFrisson.fr": "398",
      "CinePlusPremier.fr": "322", "ComediePlus.fr": "534", "ComedyCentral.fr": "806", "Equidia.fr": "540", "Eurosport1.fr": "101",
      "Eurosport2.fr": "436", "France2.fr": "26", "France24.fr": "311", "France3.fr": "926", "France4.fr": "544", "France5.fr": "545",
      "FranceInfo.fr": "670", "GolfPlus.fr": "378", "Gulli.fr": "549", "InfosportPlus.fr": "551", "LCI.fr": "553",
      "LaChaineMeteo.fr": "552", "M6.fr": "313", "M6Music.fr": "352", "MCM.fr": "556", "MTV.fr": "470", "Mangas.fr": "613",
      "Melody.fr": "580", "Mezzo.fr": "560", "Nickelodeon.fr": "591", "NickelodeonJunior.fr": "593", "NovelasTV.fr": "693",
      "OlympiaTV.fr": "813", "ParisPremiere.fr": "294", "PlanetePlus.fr": "270", "PolarPlus.fr": "692", "RMCDecouverte.fr": "595",
      "RMCSport1.fr": "732", "RMCSport2.fr": "733", "RTL9.fr": "505", "Seasons.fr": "577", "TF1.fr": "312",
      "TF1SeriesFilms.fr": "526", "TIJI.fr": "583", "TMC.fr": "584", "TeleToonPlus.fr": "582", "Teva.fr": "292", "TvBreizh.fr": "586",
      "UshuaiaTV.fr": "142", "W9.fr": "296", "beINSPORTS1.fr": "381", "beINSPORTS2.fr": "384", "beINSPORTS3.fr": "516",
      "beINSPORTSMAX4.fr": "596", "beINSPORTSMAX5.fr": "597", "beINSPORTSMAX6.fr": "598", "beINSPORTSMAX7.fr": "599",
      "beINSPORTSMAX8.fr": "603", "beINSPORTSMAX9.fr": "604", "beINSPORTSMAX10.fr": "605", "serieclub.fr": "356",
      "NT1.fr": "570", "LaChaineParlementaire.fr": "554", "Cherie25.fr": "440", "T18.fr": "1167", "LEquipe21.fr": "451",
      "DAZN.fr": "1077", "Ligue1Plus3.fr": "1174", "Ligue1Plus4.fr": "1179", "Ligue1Plus5.fr": "1180"}

# en-têtes complets d'un navigateur, repris tels quels d'iptv-org/epg (sites/canalplus.com) : l'User-Agent seul est refusé
HEAD = {'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'fr-FR,fr;q=0.6', 'Accept-Encoding': 'gzip, deflate', 'Pragma': 'no-cache', 'Priority': 'u=0, i',
        'Sec-CH-UA': '"Not:A-Brand";v="99", "Brave";v="145", "Chromium";v="145"', 'Sec-CH-UA-Mobile': '?0',
        'Sec-CH-UA-Platform': '"Windows"', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1', 'Sec-GPC': '1', 'Upgrade-Insecure-Requests': '1'}

def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=HEAD), timeout=20) as r:
        b = r.read()
        enc = r.headers.get('Content-Encoding', '')
    if enc == 'gzip': b = gzip.decompress(b)
    elif enc == 'deflate': b = zlib.decompress(b)
    return json.loads(b)

def main():
    out, ok, ko = {}, 0, 0
    try:
        token = get(API + '/authenticate.json/webapp/6.0?experiments=beta-test-one-tv-guide:control').get('token')
    except Exception as e:
        print('Canal+ : jeton refusé (' + str(e) + '), guide fait sans', file=sys.stderr); token = None
    for cid, sid in (CH.items() if token else []):
        items = []
        for d in (0, 1):                                # aujourd'hui et demain (jours UTC)
            try:
                j = get(f'{API}/channels/{token}/{sid}/broadcasts/day/{d}')
                items += [c for s in j.get('timeSlices', []) for c in s.get('contents', [])]
            except Exception: ko += 1
            time.sleep(0.25)                            # sans hâte : ~200 demandes en tout, toutes les 3 h
        l = sorted({int(c['startTime']) // 1000: [int(c['startTime']) // 1000, 0, (c.get('title') or '').strip(), (c.get('subtitle') or '').strip()]
                    for c in items if c.get('startTime') and c.get('title')}.values())
        for a, b in zip(l, l[1:]): a[1] = b[0]          # fin = début de l'émission suivante
        if l and not l[-1][1]: l = l[:-1]               # dernière sans fin connue : retirée
        if l: out[cid] = l; ok += 1
        if ko >= 12 and not ok: print('Canal+ : demandes refusées, arrêt', file=sys.stderr); break
    print('Canal+ :', ok, 'chaînes,', ko, 'demandes en échec', file=sys.stderr)
    json.dump({'at': int(time.time() * 1000), 'ch': out}, sys.stdout, ensure_ascii=False, separators=(',', ':'))

if __name__ == '__main__':
    main()
