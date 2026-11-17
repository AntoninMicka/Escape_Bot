# Datové hry a lokální engine

Hra je definovaná standardní dvojicí `story_template` + `realization` v
`backend/content`. Lokální engine je společný doplněk pro podporované scénáře;
nevzniká samostatná aplikace ani program pro konkrétní hru.

## Nastavení hry

Zkompilovaný scénář může obsahovat:

```json
"execution": {
  "ruleset": "checkpoints-v1",
  "offline_engine": "required"
}
```

| `offline_engine` | Chování |
| --- | --- |
| `disabled` | Výchozí stav. Hra používá běžnou serverovou relaci; lokální přehrávač ji odmítne. |
| `optional` | Nabídka umožní serverovou relaci nebo stažení do telefonu. |
| `required` | Hra se spouští lokálně; vytvoření serverového lobby je odmítnuté. |

Nastavení je vlastností scénáře, nikoliv druhu lobby, instalace PWA nebo názvu hry.
Šablona `geo_riddles` zpřístupňuje toto pole přes proměnnou
`settings.offline_engine`. Existující editor jej zobrazuje jako výběr
**Vypnutý / Volitelný / Povinný**. Pro jiné šablony je potřeba deklarovat odpovídající
proměnnou a vazbu v runtime; chybějící nastavení zachovává stávající chování.

První podporovaná sada pravidel `checkpoints-v1` zahrnuje textové odpovědi,
stanoviště odemykaná polohou, automatické odemčení po splnění závislostí, díly
řešení a dokončovací úlohu. Není vázaná na počet úloh ani lokalitu. Nepodporovaná
pravidla s aktivovaným lokálním enginem zastaví validaci/sestavení; žádná minihra
se tiše nenahrazuje jiným typem. Stávající 3D hry a ostatní adaptéry dál používají
svůj dosavadní engine.

## Podhůra

- Šablona: `backend/content/templates/geo_riddles.json`.
- Realizace: `backend/content/realizations/podhura.json`.
- Šest souběžných checkpointů má prázdné `requires`.
- Sedmý uzel je společné finále s `activation: automatic` a závislostí na vyřešení
  všech šesti checkpointů. Není to další místo k návštěvě.
- Uzel `puzzles.final.completes_game` určuje dokončení hry správnou odpovědí.

Pro aktuální online ladění má Podhůra `offline_engine: disabled`. Hra je nyní publikovaná jako **Podhůra — TEST GPS**, verze `0.2.3`. Obsahuje
výslovně testovací zadání a simulované body; nejde o skutečná stanoviště Podhůry.
Polohovou simulaci povoluje datové nastavení `settings.allow_position_simulation`.
Společný lokální přehrávač při tomto nastavení nabídne panel TEST; produkční
hra má mít tuto volbu vypnutou.

Kolegové doplní `variables.tasks.riddle_1` až `riddle_6`: `title`, `instructions`,
`answers` (pole alternativ), `fragment` (získaný díl) a `content_pending: false`.
Polohy jsou v `variables.world.checkpoints`: WGS84 `lat`, `lon`, `radius_m`.
Do `variables.final` doplní zadání, přijímané odpovědi, text úspěchu a odstraní
`content_pending`. Pravidlo skládání dílů určí přímo zadání finále, engine je
nepředepisuje. Následně nastaví `settings.publication_status: published` a zvýší
verzi hry i realizace. Hra se zkontroluje, sestaví a publikuje běžným postupem.

Odemčená hádanka zůstává dostupná i po odchodu ze stanoviště. Návštěvy a řešení
nemají předepsané pořadí. Výchozí GPS pravidla jsou přesnost nejvýše 35 m a tři
sekundy souvislých aktuálních měření v rádiusu. Tato čísla jsou také v datech.

## Spuštění a uložení v telefonu

Hlavní nabídka čte `offline_engine` z katalogu. Pro volitelný/povinný režim nabízí
přípravu hry v telefonu. Společný lehký přehrávač je na `/offline/`; konkrétní hru
vybírá parametr `scenario`, ne samostatný HTML soubor pro každou hru.

Přehrávač se instaluje jako PWA přes HTTPS. Má vlastní úzký service worker, který
ukládá společný engine a rozhraní bez hlavního klienta, 3D enginu nebo CDN.
Definice stažených her a jejich verze jsou v místní knihovně, postup je uložený
odděleně pro ID a verzi scénáře. Není potřeba spojení s herním serverem během hry.
Cloudová serverová varianta sdílí stejný modul pravidel jako telefon; Python
backend podporuje stejná pole v dosavadním stavovém automatu.

Před odchodem je nutné vyčkat na potvrzení, že hra i engine jsou připravené pro
offline spuštění. Staré verze uložených her se automaticky nepřepisují. Změněná
definice musí dostat novou verzi. Nový service worker neaktivuje aktualizaci
uprostřed otevřené hry. Po úplném zavření a opětovném otevření lze načíst nové vydání.

Postup je lokální na jednom telefonu; tým může telefon sdílet. Nejde o sdílenou
serverovou týmovou relaci, synchronizaci nebo soutěžní serverový výsledek.
Export a obnova JSON zálohy chrání proti ztrátě místních dat prohlížeče. Lokální
ověření není ochranou proti čtení odpovědí z herních dat nebo falšování GPS.

Offline mapový balík není součástí této změny. Odkazy na stanoviště v OSM potřebují
připojení. Herní engine žádné mapové dlaždice nestahuje ani neukládá. Luštění a
ověřování polohy jsou nezávislé na mapové službě.

## Ověření

```bash
npm --prefix cloudflare run build:assets
npm --prefix cloudflare run typecheck
npm --prefix cloudflare test
PYTHONPATH=backend backend/.venv/bin/python -m unittest discover -s backend/tests
```

Testy kontrolují všech 720 pořadí šestice úloh, odlišný scénář se dvěma úlohami,
všechny tři politiky, finální závislosti, GPS měření, zálohu a shodné výsledky
telefonu a cloudového enginu. Katalogové testy ověřují skrytí konceptu a zachování
stávajících her. Před přijetím je potřeba skutečný Android/iPhone: instalace,
stažení hry, restart offline, GPS na skutečném stanovišti a dokončení finále.


## Aktuální testovací průchod na localhost

Otevřete `https://localhost:8088/offline/?scenario=podhura` a počkejte na stažení.
V panelu **TEST · simulace polohy** vyberte stanoviště a stiskněte odeslání polohy.
Po alespoň třech sekundách, ale dříve než za patnáct sekund, stiskněte odeslání
znovu. Úloha se odemkne stejnými pravidly jako při skutečném GNSS měření; poloha
zařízení ani oprávnění k ní nejsou pro tento panel potřeba. Postup opakujte
v libovolném pořadí. Odpověď na úlohu je její číslo (1 až 6), finální kód `123456`.

Simulované body mají délku `15.000000` a šířky `50.000000`, `50.001000`,
`50.002000`, `50.003000`, `50.004000`, `50.005000`. Nejde o návrh trasy v Podhůře.
Pro další pokus lze použít **Začít znovu**. Po doplnění skutečných zadání vypněte
simulaci a zvyšte verzi, aby testovací postup neovlivnil ostrou hru.

Úvod Podhůry je v datech `game.introduction`: „koukni do mapy a hledej“.
Mapa stanovišť je v lokálním přehrávači přístupná ihned při otevření hry; zvolený
bod lze zvýraznit přepínačem stanoviště. OSM podklad vyžaduje síť.

Aktuální ladění probíhá v hlavním klientu na `/?game=podhura`, v režimu GEO.
Lokální engine je vypnutý. Mapa nabízí u stanovišť tlačítko **TEST: ODESLAT POLOHU**;
pro odemčení odešlete polohu dvakrát s odstupem 3 až 15 sekund.

## Datové komponenty Podhůry

Podhůra nyní definuje `variables.components` a `variables.presentation`.
Zapnuté jsou mapa, hádanky, zprávy, výsledky a zvuk; skener, oba 3D pohledy,
hlasové zprávy, avatary, selfie a role zařízení jsou vypnuté. Interkom má jen
adresáty „hra“ a „podpora“, definované v těchto datech. Lze vypnout celou komponentu
nastavením `components.intercom.enabled: false`, aniž by se měnila pravidla úloh.
Úlohy a získané díly zůstávají přístupné i po vyřešení; mapa je první zobrazená
komponenta. Verze Podhůry s tímto oddělením je `0.3.0` a dál používá online engine.

Při kontrolách je potřeba používat `./run.sh test backend`, který běží s odděleným
`ESCAPEBOT_DATA_DIR` v dočasné složce. Integrace nesmí zapisovat do rozehraných relací.
