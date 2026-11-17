# Instalace hry do telefonu

Hru publikujte na HTTPS a v telefonu otevřete její hlavní adresu. Pouhá HTTP adresa počítače v místní síti pro PWA nestačí.

- Android / Chrome: klepněte na „Instalovat do telefonu“ a potvrďte systémovou nabídku. Pokud ji prohlížeč nenabídne, použijte jeho nabídku „Instalovat aplikaci“ nebo „Přidat na plochu“.
- iPhone / Safari: Sdílet → Přidat na plochu; pokud se nabízí „Otevřít jako webovou aplikaci“, zapněte ji.

Po instalaci spusťte hru ikonou na ploše. Samostatné okno nemá vynucenou orientaci; konkrétní hra může mít vlastní požadavky na rozložení.

Service worker ukládá statické soubory aplikace. API a serverový stav vyžadují síť. Při startu hry s lokálním enginem se automaticky stáhnou její data i definovaný mapový balík. Odemykání a odpovědi potom běží bez sítě; výsledky se synchronizují na server po obnovení připojení.

## Ruční ověření po nasazení

1. V Android Chrome ověřte instalaci, ikonu a spuštění bez adresního řádku.
2. Totéž ověřte na iPhonu přes Safari a Přidat na plochu.
3. V instalované aplikaci se již nezobrazuje instalační tlačítko.
4. Po prvním úplném načtení vypněte síť a ověřte opětovné otevření statického rozhraní. Dostupnost serverové hry a map posuzujte samostatně.
5. Po novém nasazení ověřte aktualizaci aplikace a zachování přihlášení a rozehrané hry.

Systémovou nabídku řídí prohlížeč; její dostupnost nelze vynutit skriptem. Ověření sestavení nenahrazuje tyto kontroly na telefonech.
