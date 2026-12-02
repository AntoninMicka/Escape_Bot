# Šablony a konkrétní provedení her

Scénář se od verze schématu 1 skládá ze dvou zdrojů:

- `story_template` vlastní příběh, šifry, herní objekty, pravidla postupu a kontrakty uzlů;
- `realization` obsahuje pouze konkrétní hodnoty místa: názvy, ID a tokeny checkpointů,
  čísla místností a další lokální obsah.

První dvojici tvoří `backend/content/templates/lost_in_time.json` a
`backend/content/realizations/hotel_kraskov.json`. Server ji skládá při startu. Původní
`backend/scenario.json` zatím zůstává jako kompatibilní referenční soubor a test hlídá,
že zkompilovaný výsledek je přesně shodný.

## Pravidla formátu

Oba dokumenty mají `schema_version`, `kind`, stabilní `id` a sémantickou `version`.
Šablona obsahuje `runtime`, `variable_schema`, kontrakty a jejich vazby. Realizace
přesně odkazuje na ID a verzi šablony a dodává objekt `variables`.

Každý `node_contract` musí mít v šabloně právě jednu položku v `node_bindings`.
Po dosazení proměnných musí vazba ukazovat na existující uzel správného typu a mít
všechny požadované schopnosti. Změna kontraktu vyžaduje novou verzi šablony a
vědomou aktualizaci realizace.

## Proměnné

Šablona deklaruje očekávané proměnné pomocí tečkovaných cest:

```json
"variable_schema": {
  "location.name": {"type": "string"},
  "checkpoints.public_archive.id": {"type": "string"},
  "map.initial_view": {"type": "object", "required": false}
}
```

Podporované typy jsou `string`, `number`, `boolean`, `object`, `array` a `any`.
`required` je ve výchozím stavu zapnuté.

Řetězcová interpolace funguje v hodnotách i klíčích JSON. Díky dynamickému klíči se
přejmenování checkpointu propíše do mapy checkpointů i všech návazností:

```json
"${checkpoints.public_archive.id}": {
  "label": "${checkpoints.public_archive.name}"
}
```

Celou hodnotu libovolného typu, například mapový objekt, checkpoint nebo seznam,
lze vložit beze změny konstrukcí:

```json
"initial_view": {"$var": "map.initial_view"}
```

Chybějící proměnná, špatný typ, objekt vložený doprostřed textu nebo kolize dvou
dynamických klíčů zastaví kompilaci před spuštěním serveru.

## Kontrola a kompilace

Výsledek lze vypsat bez změny zdrojových souborů:

```bash
PYTHONPATH=backend python3 -m escape_bot.scenario_composer \
  backend/content/templates/lost_in_time.json \
  backend/content/realizations/hotel_kraskov.json
```

Volba `--output cesta.json` výsledek uloží. Server podporuje výběr jiné dvojice přes
adresáře `ESCAPEBOT_TEMPLATE_DIR` a `ESCAPEBOT_REALIZATION_DIR` a výchozí realizaci
`ESCAPEBOT_SCENARIO_ID`. V produkci se vždy ověří úplnost vazeb, schopnosti a
návaznost checkpointů ještě před zpřístupněním hry.

## Katalog a odolnost serveru

Server načítá každou realizaci samostatně. Chyba JSON, chybějící šablona, neplatná
proměnná nebo porušená trasa vyřadí pouze dotčenou realizaci. Ostatní hry i
administrace zůstanou dostupné. Pokud není platná žádná hra, server nastartuje v
servisním režimu a odmítne pouze pokus o zahájení herní relace.

Každá realizace deklaruje podporované `modes`. Lobby je rozděluje do tří nezávislých
větví:

- `online_doom` pro čistě online hry;
- `on_site_qr` pro hry na místě s QR checkpointy;
- `geo` pro OSM/GEO/GNSS hry odemykané polohou.

Jedna větev může nabídnout více realizací, včetně více her ve stejné lokalitě.
Konkrétní `scenario_id` i typ lobby se ukládají do relace a zachovají se po restartu.

## První verze editoru

Administrace obsahuje kartu **Editor her**. Z katalogu načte zdrojovou šablonu a
realizaci. Z `variable_schema` vytvoří formulář pro texty, čísla, objekty a další
hodnoty a samostatnou tabulku ID, názvů a tokenů checkpointů. Pokročilý JSON editor
zůstává dostupný pod rozbalovacím detailem. Obě podoby používají stejnou serverovou
validaci jako start aplikace. V této fázi editor záměrně nezapisuje na disk; slouží k
bezpečné přípravě a ověření datového modelu před doplněním verzovaného publikování.

## Deklarativní fáze

Šablona nemusí používat pevné fáze Kraskova. `phase_engine` určuje libovolnou
počáteční fázi, cílovou fázi finále a přechody vyvolané zprávou hráče:

```json
"phase_engine": {
  "initial_phase": "briefing",
  "completion_phase": "verdict",
  "transitions": {
    "briefing": {
      "event": "player.message",
      "match": "any",
      "next_phase": "vote_code"
    },
    "vote_code": {
      "event": "player.message",
      "match": "equals",
      "value": "12",
      "next_phase": "evidence_walk",
      "set_flags": {"map_unlocked": true}
    }
  }
}
```

Podporované podmínky jsou `any`, `contains` a `equals`. Zprávy při vstupu, úspěchu
a neúspěchu zůstávají v odpovídajících položkách `phases`. Loader ověřuje, že
počáteční i cílové fáze přechodů skutečně existují. Starý monolitický scénář má po
dobu migrace kompatibilní fallback.

Místnosti už nejsou omezené na pokoj 104. Každá položka `rooms` se automaticky
zobrazí jako přístupový panel, jakmile jsou splněné její `requires_checkpoints`;
název, PIN, nápovědy i výsledná vlajka se odvozují z jejího ID a dat šablony.

## Komponenty miniher

Šablona deklaruje používané typy miniher a mapuje je na vestavěné adaptéry:

```json
"puzzle_components": {
  "witness_grid": {"adapter": "line_game"},
  "warehouse_navigation": {"adapter": "sokoban"},
  "coded_statement": {"adapter": "answer"}
}
```

Hádanka pak používá logický typ šablony, například `"type": "witness_grid"`.
Engine z registru adaptéru získá podporované události, tvorbu veřejného stavu,
restart, způsob odevzdání a dokončovací signál (`answer`, `game_complete`,
`team_complete`, sestavení s následnou odpovědí nebo aktivace finále). Díky tomu může několik šablon pojmenovat stejnou herní
mechaniku podle vlastního příběhu bez dalšího větvení ve state machine.

Vestavěné adaptéry jsou `answer`, `line_game`, `mine_karel`, `triad`, `sokoban`,
`archive_vector` a `finale`. Neznámý adaptér nebo chybějící konfigurace `game` či
`assembly` vyřadí pouze dotčený scénář z katalogu. Staré scénáře bez manifestu mají
kompatibilní odvození podle `type`.

Editor zobrazuje manifest komponent v samostatné tabulce, včetně použitého adaptéru
a seznamu hádanek. Změna adaptéru se ověří stejným validátorem; například mřížkový
adaptér bez objektu `game` nelze publikovat.

Toto je základ pro editor: šablonový editor bude upravovat herní logiku a deklarace
proměnných, zatímco editor realizace nabídne formulář vygenerovaný z
`variable_schema`. Doom může vzniknout jako jiná herní šablona; geo/mapová varianta
může sdílet příběhovou šablonu a dodat polohy, mapový objekt a checkpointy pomocí
proměnných.

## Volitelný lokální engine

Hra může nastavit `execution.offline_engine` na `disabled` (výchozí), `optional`
nebo `required`. Pravidla a obsah zůstávají ve scénáři. První podporovaná sada
`checkpoints-v1` dovoluje nezávislá GEO stanoviště a společné finále. Šablona
`geo_riddles` a realizace `podhura` obsahují šest úloh s volným pořadím.
Podhůra — DevilAI obsahuje šest šifer, GPS checkpointy podle fotografií a finále
s knihou hříšníků (viz [podklady Podhůry](podhura/README.md)). Nastavení `checkpoint_order: any` mění validaci lineární
trasy na validaci grafu závislostí. Podrobnosti jsou v [lokálním enginu](local-engine.md).

## Komponenty a adresáti interkomu jsou data hry

`runtime.components` určuje dostupné komponenty. Nevyjmenovaná komponenta se
nezapíná automaticky. Stejnou konfiguraci čte online klient i lokální přehrávač.

```json
"components": {
  "map": {"enabled": true, "available_from_start": true},
  "puzzles": {"enabled": true},
  "intercom": {
    "enabled": true,
    "channels": [
      {"id": "dispatcher", "label": "Dispečer", "sender": "Dispečer"},
      {"id": "support", "label": "Pořadatel", "sender": "Pořadatel", "role": "support"}
    ]
  },
  "scanner": {"enabled": false},
  "world_3d": {"enabled": false}
}
```

Přepínač `intercom.enabled: false` odstraní celou komponentu včetně ovládání
adresátů. Odeslání zprávy nepovolenému adresátovi odmítá i engine. Hádanky a
polohové odemykání fungují nezávisle na interkomu. Názvy a počet adresátů nejsou
v klientu pevné. Volitelná pole adresáta jsou `avatar_initials`, `voice`, `reply`
(pro lokální datovou odpověď) a `command_adapters` (např. `sokoban`). Role `support`
navazuje adresáta na službu pořadatele; jeho ID nemusí být `support`.

Další přepínatelné komponenty jsou `leaderboard`, `world_2d`, `device_roles`,
`cipher_tools`, `sound`, `voice`, `avatars`, `selfie` a `visual_effects`.
`presentation` obsahuje názvy částí UI a `initial_tab`. Stará hotelová mapa je
v `presentation.map_layout`; geometrie 2.5D prostoru je v `spatial_fallback`.
3D komponenta dostává adresu přehrávače a dat světa v `world_3d.url`.

Herní fáze, jejich přechody, kompatibilní názvy starých fází, konkrétní checkpointy,
odpovědi, příběhové repliky miniher (`puzzle.feedback`), obrázky, finální scéna
(`puzzle.presentation`) a herní assety (`assets`) zůstávají ve scénáři. Jména
adresátů ani konkrétní odpověď se nesmějí odvozovat z ID hry v enginu.


## Automatická offline příprava a oblast mapy

Offline režim neotvírá samostatný přehrávač ani instalátor. Při běžném startu
klient automaticky připraví herní data a požadovaný mapový balík; výsledky dále
zapisuje server po doručení lokálních událostí. `components.map.coverage` je
povinné u každé zapnuté mapy. Pro offline GEO mapu jsou povinné také
`components.map.package` (GeoJSON URL a SHA-256) a pokrytí všech stanovišť.
Vzhled každé mapy definuje `components.map.style`; žádné herní téma není v rendereru.
Podrobnosti jsou v [kontraktu lokálního enginu](local-engine.md).

## Rozpracovaná spustitelná GEO hra

`settings.publication_status: "preview"` v šabloně `geo_riddles` 1.1.0
zařadí hru do běžné nabídky a dovolí automatickou offline přípravu.
Pouze úlohy výslovně označené `content_pending: true` mohou mít chybějící
řešení či fragment; odpovědi na ně engine odmítá bez započítání pokusu.
Zadání, vazby uzlů, GPS souřadnice i mapové pokrytí se stále ověřují.
`draft` zůstává skrytý a nespustitelný, `published` vyžaduje kompletní obsah.

U odemčených úloh lze předat `reference_book`: seznam záznamů s `id`, `name`,
`sin`, `punishment` a od nuly počítaným `highlight_index` označujícím zvýrazněné písmeno
ve jméně. Záznamy se zobrazují jako rozbalovací kniha, také v offline enginu.
