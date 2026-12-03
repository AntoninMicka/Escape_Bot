# Podhůra — DevilAI

Verze **0.6.1** obsahuje šest nezávislých šifer, skutečné GPS checkpointy,
offline mapu a dokončené finále. Pořadí návštěv je libovolné. Krmelec č. 6 je
vyřazen; interní `riddle_6` představuje Přístřešek č. 7.
Scénář je `published` a lze jej spustit běžným způsobem. Simulace polohy je zapnutá pro testování: tlačítko TEST u stanoviště
odešle polohu a po požadované výdrži ji potvrdí druhým vzorkem.

| Stanoviště | Podklad ve hře | Výsledek |
| --- | --- | --- |
| 1 Kámen hříšníků | Pekelná brána, malý polský kříž | 7318 |
| 2 Palouček hříšníků | Brána do pekla: přiřazení pěti hříchů | 45938 |
| 3 Obřadní vrch | Překřížené kabely z dodaného PDF | 3617 |
| 4 Pekelná posilovna | Logické zadání Zastavené hodiny z Excelu | 7553 |
| 5 Rozcestí hříšníků | 3A5 a počítadlo žhnoucích uhlíků | 3105 |
| 7 Přístřešek | Šachovnice a pravidla z Excelu | 4875 |
| 8 Čertova skála | Kniha hříšníků: šest zvýrazněných písmen | BRANOU |

## Mapové podklady

Trasa je uložená v [trasa.geojson](trasa.geojson); obsahuje 30 lomových bodů
uživatelem sdíleného měření, nikoliv 30 stanovišť. Po dodání ZIP se podařilo
přiřadit všech šest stanovišť podle odpovídajících původních fotografií a jejich
EXIF GPS. [Přiřazení a přesné souřadnice](zdroje/checkpointy-gps.json) zaznamenávají
zdrojový snímek u každého bodu.

Scénář používá skutečný balík `client/assets/maps/podhura.geojson` s aktualizovaným
SHA-256 a pokrytím celé trasy. Mapa zachovává pekelný vzhled a uvádí připsání OSM.
Start u rozhledny a cíl u skály jsou také označené v mapovém balíku.
Finále se odemyká po šesti úlohách; fyzický příchod ke skále aplikace nekontroluje.

GPS označuje místo fotografujícího při průzkumu, nikoliv geodeticky zaměřený objekt.
Checkpointy mají poloměr 35 m, požadovanou přesnost 35 m a výdrž 3 s. Přesná lavička,
přístup ke skále, průchodnost trasy a spolehlivost GPS pod stromy vyžadují kontrolu
pořadatelem na místě. Přenos dat ani automatizované testy nenahrazují tuto kontrolu.

## Dokončení podkladů a vyřešené rozpory

- Originální kruhová šifra používá jinou variantu polského kříže než pomůcky.
  Nová SVG pekelná brána kóduje stejnou zprávu **SEDMTRIJEDNAOSM**, ale přesně
  pomocí malého kříže z aplikace. Originál zůstal uložený pro porovnání.
- Polský kříž je zdarma dostupný od začátku v **ŠIFROVACÍ POMŮCKY → Polský kříž**, i offline.
- Kabelová šifra doplňuje původně prázdné stanoviště 3. Její přiřazení k tomuto místu
  je implementační doplnění; samotná grafika, pravidla a výsledek pocházejí z PDF/Excelu.
- Hodiny mají právě jedno řešení: B=1, D=2, F=3, A=4, E=5, C=6, G=7, H=8.
- U šachů platí novější Excel místo staršího výsledku B5 v osnově. Věta o cíli H8
  byla opravena na **H1** podle skutečné tabulky a řešení. Zpětný postup od H1 vede
  jednoznačnou celou cestou ke startu B4; první čtyři řádky jsou 4, 8, 7, 5.
- HEX/BIN/DEC pracovní obrázek je uložený mezi přípravnými podklady; ve hře je
  zadání Rozcestí s uhlíky bez těchto názvů podle požadavku osnovy.

## Finále a kniha hříšníků

Na výslovný pokyn uživatele byla sestavena konzistentní kniha a heslo **BRANOU**.
Všech 50 jmen a hříchů z dodaného CSV zůstalo zachováno. Šesti osobám byla
přiřazena evidenční čísla odpovídající výsledkům a práce související s HellServerem.
Každé jméno má jedno zvýrazněné písmeno, tedy i záznamy sloužící jako rozptýlení.

| Stanoviště | Ev. č. | Jméno | Písmeno |
| --- | --- | --- | --- |
| 1 | 7318 | Bonifác Šoupal | B |
| 2 | 45938 | Rozálie Kynclová | R |
| 3 | 3617 | Apolena Vrtichvostová | A |
| 4 | 7553 | Ignác Pivoňka | N |
| 5 | 3105 | Otýlie Plíhalová | O |
| 7 | 4875 | Kunhuta Peciválová | U |

Kniha je přímo v aplikaci u odemčeného finále a funguje offline.
[Tisknutelná kniha](kniha-hrisniku.html) používá stejná data a stejné zvýraznění
jako aplikace; [data knihy](kniha-hrisniku.json) a [řešení pro pořadatele](zdroje/finale-reseni.json)
jsou uložená samostatně. Původní CSV (Bonifác 4817) i osnova (Bonifác 7318) jsou
odlišné; použito je 7318, které odpovídá dodané šifře. Bez výsledku stanoviště je
možné hledat podle serverových trestů, ale všechny úlohy jsou stále podmínkou finále.

## Zdroje

- [Obrázky z ODT](obrazky/README.md): všech 20 obrázků beze změny.
- [Původní Excel](zdroje/sifry.xlsx), [obsah buněk](zdroje/excel-bunky.json).
- [Původní PDF kabelů](zdroje/sifra-kabely.pdf), [původní CSV knihy](zdroje/kniha-hrisniku-original.csv).
- [Manifest ZIP](zdroje/manifest.json): kontrolní součty všech 58 souborů a GPS fotografií.

Velký ZIP a všech 49 plnorozměrových fotografií se neduplikují do herního balíku;
původní archiv zůstává u uživatele v Downloads. Herní obrázky, mapový balík a kniha
se připravují offline běžným startem hry. Nebyl proveden vzdálený deploy ani test
na telefonu v terénu. LED světla, řetězy a skrýše popsané v osnově jsou fyzická příprava pořadatele.

## Příprava přes hotspot

Každý telefon musí přes HTTPS otevřít aplikaci, připojit se ke své hře a spustit ji ještě online. Vyčkejte na dokončení přípravy herních dat a mapy. Před odchodem od hotspotu vypněte Wi-Fi i mobilní data a ověřte mapu, obrázky, pomůcky a obnovení stránky. Povolení polohy ponechte zapnuté.

Po přípravě fungují stanoviště, ověřování odpovědí, notes i kniha offline. Výsledky čekají v telefonu a odešlou se po návratu připojení. Živá komunikace s pořadatelem a serverový žebříček potřebují síť. Nemažte data prohlížeče a nepoužívejte anonymní režim. Test skutečných telefonů v terénu zůstává nutný.

Nově nalezené úkoly se zobrazují nahoře. U vyřešeného úkolu lze zaznamenat kód do notesu; finále navíc automaticky vypisuje všechny získané kódy v pořadí stanovišť. Tučné písmeno se nachází v rozbaleném popisu hříchu, nikoli ve jménu.
