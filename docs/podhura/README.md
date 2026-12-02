# Podhůra — DevilAI

Verze 0.5.2 přenáší dodaný příběh a šest nezávislých stanovišť do aplikace.
Krmelec (č. 6) je vyřazen. Interní `riddle_6` představuje Přístřešek (č. 7),
aby zůstala zachována šablona šesti úloh. Finále je Čertova skála (č. 8).

Scénář je **preview** a lze jej běžně spustit včetně offline přípravy.
Nehotové šifry jsou viditelné po odemčení stanoviště, ale nepřijímají odpovědi.
Finále zůstává nedokončené; hra se nesmí tvářit jako úspěšně dohraná.
Stav **published** nadále vyžaduje všechna zadání a řešení.
Offline engine, volné pořadí a pekelný vzhled mapy zůstávají zachované.
Původní mapový balík a souřadnice jsou pouze simulované; simulace zůstává
zapnutá pro vývoj. Odkaz na trasu: https://mapy.com/s/ratoferufo
Odkaz se při zpracování nepodařilo načíst; skutečné polohy nebyly ověřeny.

| Stanoviště | Výsledek z podkladu | Zbývá doplnit |
| --- | --- | --- |
| 1 Kámen hříšníků | 7318 | Grafika zašifrovaného zadání pekelné brány; tabulka je v aplikaci |
| 2 Palouček hříšníků | 45938 | Zadání šifry u stromu; LED duše na pařezech |
| 3 Obřadní vrch | neuveden | Zadání a výsledek; řetězy mezi čtyřmi stromy |
| 4 Pekelná posilovna | neuveden | Excel HODINY, výsledek a přesná skrýš/nápověda |
| 5 Rozcestí hříšníků | 3105 | Ověřit značení 3A5 v terénu |
| 7 Přístřešek | B5 | Excel ŠACHY: pravidla, šachovnice, tahy a cíl |
| 8 Čertova skála | neuveden | Kniha hříšníků, zvýraznění písmen a finální heslo |

Rozcestí obsahuje textové počítadlo žhnoucích/vyhaslých uhlíků s vahami 8, 4, 2, 1;
zadání nepoužívá zkratky HEX, BIN ani DEC. Ostatní nehotová zadání jsou označená
`content_pending`; známé výsledky jsou uložené v datech pro budoucí dokončení.

Tabulka polského kříže je dostupná od začátku zdarma v **ŠIFROVACÍ POMŮCKY → Polský kříž**, také offline.
Stanoviště 1 stále čeká na vlastní zašifrované zadání; referenční tabulku není potřeba doplňovat.

## Kniha hříšníků

`kniha-hrisniku.json` obsahuje všech 50 dodaných záznamů.
`kniha-hrisniku.html` je tisknutelná pracovní verze (A4 na šířku).
Čísla 45938, 3105 a B5 v dodaném seznamu nejsou. Před finálním sestavením
je nutné přiřadit záznamy všem šesti výsledkům, vybrat heslo a zvýraznit
právě jedno písmeno v každém vybraném jméně. Záměrně zatím žádná písmena
ani náhradní evidenční čísla nevymýšlíme. Herní finále vyžaduje všech šest úloh;
pravidlo pro pomoc týmům s chybným dílčím výsledkem zbývá upřesnit pořadatelem.

`podklady.txt` uchovává dodané přípravné pokyny a úplné texty bez úvodního testu úprav.
Před publikováním doplňte také polohu startu a cíle, skutečný OSM balík s pokrytím,
kontrolní součet a vypněte simulaci. Současné finále se odemkne automaticky po
šesti úlohách; fyzický příchod ke skále zatím aplikace nekontroluje.
