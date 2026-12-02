# Offline vyhodnocování ve společném klientu

Hra zůstává standardní dvojicí dat `story_template` + `realization`. Offline engine
je doplněk společného klienta. Neexistuje zvláštní instalátor, offline aplikace ani
samostatná stránka pro přípravu hry.

## Nastavení a start

```json
"execution": {"ruleset": "checkpoints-v1", "offline_engine": "required"}
```

- `disabled`: úlohy vyhodnocuje server.
- `optional`: hráč může v běžné nabídce zvolit offline vyhodnocování.
- `required`: klient vyhodnocuje odemykání a odpovědi lokálně automaticky.

Ve všech režimech vzniká běžná serverová relace. Při startu lokálního režimu klient
bez dalšího potvrzování stáhne definici hry, potřebná data, mapový balík a společné
rozhraní. Zobrazí pouze průběh přípravy a po úspěchu rovnou hru. Přenos není možné
fyzicky zaručit okamžitý na libovolném připojení; žádný dodatečný instalační krok
ani ruční výběr balíku není potřeba. Při chybě se hra neoznačí za připravenou a
nabídne opakování. První start potřebuje spojení se serverem; připravenou relaci
lze znovu otevřít bez sítě.

PWA instalace je nadále standardní instalací celého Escape Botu do telefonu.
Lokální engine přebírá pouze `geo.position` a `puzzle.submit`. Interkom, správa,
soutěžní pravidla a zápis výsledků dál patří serveru.

## Serverové výsledky

Každá lokální událost se spolu s postupem atomicky uloží do místní fronty. Při
připojení ji klient odešle jako `offline.event` s ID operace, verzí hry, časem a
pořadovým číslem. Server zkontroluje verzi, návaznost, typ příkazu a zadané řešení,
provede běžná pravidla hry a zapisuje výsledek dosavadní serverovou cestou.
Neodesílá se klientem vypočítané skóre nebo pouhé tvrzení „hra dokončena“.

Při ztrátě připojení fronta zůstává uložená i po zavření/obnovení stránky.
Opakované doručení stejné operace je idempotentní. Událost zmizí až po odpovědi
serveru; odmítnutá událost zůstává výslovně označená a nevede k falešnému potvrzení
serverového zápisu. Čas dokončení vychází z přijaté události, nikoliv z prodlevy do
obnovení spojení. Serverové uzavření soutěže a další organizační pravidla platí
stejně jako u online hry.

Provozní stav a pravidla soutěže jsou serverová autorita. Lokální odpovědi a GPS
nejsou ochranou proti úmyslnému podvádění; herní balík lze technicky přečíst.

## Povinné pokrytí mapy

Každá zapnutá mapová komponenta definuje `coverage`. Geografická mapa používá
WGS84, místní/schematická mapa může uvést `coordinate_system: "local"`.

```json
"map": {
  "enabled": true,
  "available_from_start": true,
  "coverage": {"west": 14.999, "south": 49.999, "east": 15.001, "north": 50.006},
  "package": {"format": "geojson", "url": "assets/maps/map.geojson", "sha256": "..."},
  "style": {"background": "#170707", "road": "#ffb35c", "marker_symbol": "😈"}
}
```

Offline geografická mapa musí dodat lokální GeoJSON balík s kontrolním součtem a
pokrytím celé deklarované oblasti. Stanoviště mimo pokrytí nebo chybějící balík
zastaví validaci/přípravu. Jiný typ offline mapového balíku není zatím podporovaný;
nepřechází se tiše na online iframe. Data balíku se kontrolují při sestavení i
stažení. Renderer nepotřebuje síťové dlaždice, CDN ani cizí mapovou knihovnu.

Styl mapy patří každé hře: barvy podloží, cest, vody, budov, lesa, popisků, hráče,
vyřešených/ostatních stanovišť a symbol značky jsou v `components.map.style`.
Podhůra má **Pekelnou mapu** s temným podložím, žhavými cestami a čertovskými značkami.

Mapový balík Podhůry je malý skutečný výřez OSM pro dosavadní simulované body,
nikoliv návrh skutečné trasy v Podhůře. Obsahuje atribuci a zdroj pod ODbL.
Skript `scripts/build_osm_map.py` převádí předem stažený OSM XML výřez podle zadaného
pokrytí na GeoJSON. Klienti stahují hotový soubor z našeho serveru. Mapové dlaždice
z `tile.openstreetmap.org` se hromadně nestahují ani neukládají.

## Aktuální Podhůra

Realizace `backend/content/realizations/podhura.json`, verze `0.4.0`, má povinný
lokální engine. Spuštění: `https://localhost:8088/?game=podhura`, v běžné GEO nabídce.
Po startu se vše připraví automaticky a rovnou se ukáže mapa s úvodem
„koukni do mapy a hledej“.

Testovací tlačítka v mapě odešlou simulovanou polohu. Každé odešlete dvakrát
s odstupem 3 až 15 sekund. Odpovědi jsou čísla úloh 1–6, finální kód `123456`.
Úlohy lze řešit v libovolném pořadí. Skutečná zadání a body stále dodají kolegové.
Pro skutečnou hru se vypne `testing.allow_position_simulation`, doplní skutečné
pokrytí a mapový balík a zvýší verze.

## Ověření

```bash
npm --prefix cloudflare run build:assets
npm --prefix cloudflare run typecheck
npm --prefix cloudflare test
./run.sh test backend
```

Backendové testy používají oddělené dočasné úložiště. Testuje se návaznost a
opakování offline událostí, opožděné doručení, zachování serverových výsledků,
povinné pokrytí a mapový balík. Izolovaný browser test prochází běžný start,
stažení mapy, odpojení sítě, dokončení šesti úloh i finále, reload bez sítě a
následnou synchronizaci na server. Skutečný Android/iPhone a GPS na místě zůstávají
samostatnou provozní kontrolou.

## Obnovení aktuálního obsahu

Při návratu online se i už připravená relace znovu ověří proti serveru.
Scénáře a katalog se načítají ze sítě; explicitní `no-store` požadavky service
worker nikdy nenahrazuje starou cache. Ve stejné verzi se obnoví zadání a obrázky,
zatímco postup a neodeslané události zůstanou zachované.

Přechod na jinou verzi nejprve uloží zálohu původního lokálního záznamu.
Odemčená existující stanoviště zůstanou odemčená; vyřešení se převezme jen tehdy,
pokud se nezměnilo řešení ani získávaný fragment. Závislá stanoviště se přepočítají.
Události čekající na odeslání z jiné verze se nepřepisují ani nemažou a přechod
blokují, dokud není jejich stav vyřešený. Při úplném výpadku sítě nadále funguje
obnova již připravené uložené relace.
