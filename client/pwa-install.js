(() => {
    const standalone = matchMedia('(display-mode: standalone)');
    if (standalone.matches || navigator.standalone) return;
    let installPrompt;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Instalovat do telefonu';
    button.style.cssText = 'position:fixed;left:8px;bottom:max(8px,env(safe-area-inset-bottom));z-index:3001;padding:10px;background:#001012;color:#0ff;border:1px solid #0aa;border-radius:6px;font:13px sans-serif';
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'max-width:min(440px,90vw);background:#001012;color:white;border:1px solid #0aa;padding:24px;font:16px/1.5 sans-serif';
    const instructions = document.createElement('p');
    instructions.textContent = !isSecureContext
        ? 'Pro instalaci otevři hru přes HTTPS. Nezabezpečená adresa v místní síti nestačí.'
        : 'iPhone: Safari → Sdílet → Přidat na plochu → zapni Otevřít jako webovou aplikaci, pokud se nabízí. Android: nabídka Chrome → Instalovat aplikaci nebo Přidat na plochu. Pokud volba chybí, načti stránku znovu po připojení k internetu.';
    const offline = document.createElement('p');
    offline.textContent = 'Ikona hry bude na ploše. Připojení je stále potřeba pro serverovou hru a mapy, které nejsou připravené pro offline použití.';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Zavřít';
    close.onclick = () => dialog.close();
    dialog.append(instructions, offline, close);
    document.body.append(button, dialog);
    window.addEventListener('beforeinstallprompt', event => {
        event.preventDefault();
        installPrompt = event;
    });
    button.onclick = async () => {
        if (!installPrompt) { dialog.showModal(); return; }
        const pending = installPrompt;
        installPrompt = null;
        try {
            await pending.prompt();
            if ((await pending.userChoice).outcome === 'accepted') button.remove();
        } catch { dialog.showModal(); }
    };
    const hide = () => { button.remove(); dialog.close(); dialog.remove(); };
    window.addEventListener('appinstalled', hide);
    standalone.addEventListener('change', event => { if (event.matches) hide(); });
})();
