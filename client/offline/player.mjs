import { offlinePolicy, validateCheckpointScenario, newCheckpointState, restoreCheckpointState, checkpointCommand, checkpointView } from '../checkpoint-engine.mjs';
const $ = id => document.getElementById(id);
const node = (tag, value) => { const el = document.createElement(tag); el.textContent = value; return el; };
const LIBRARY = 'escapeBotLocalGamesV1';
let library = {}, scenario, state, watch = null;
try { library = JSON.parse(localStorage.getItem(LIBRARY) || '{}'); } catch { $('status').textContent = 'Místní knihovnu nelze načíst.'; }
function key() { return `escapeBotLocalState:${scenario.id}:${scenario.version}`; }
function stop() { if (watch !== null) navigator.geolocation.clearWatch(watch); watch = null; if (state) state.geo_presence = {}; $('gps').textContent = 'Zapnout polohu'; }
function persist() { try { localStorage.setItem(key(), JSON.stringify(state)); $('storage').textContent = 'Postup uložen v telefonu.'; } catch { $('storage').textContent = 'Postup nelze uložit; stáhni si zálohu.'; } }
function command(type, payload) {
    const result = checkpointCommand(scenario, state, type, payload);
    state = result.state;
    const changed = result.messages.some(message => message.type === 'puzzle.result' || (message.type === 'geo.result' && message.payload.accepted));
    if (changed) { persist(); render(); }
    return result.messages;
}
function render() {
    const view = checkpointView(scenario, state), cards = [], fragments = [];
    $('title').textContent = scenario.title;
    $('tasks').hidden = scenario.components?.puzzles?.enabled !== true;
    $('fragment-section').hidden = scenario.components?.puzzles?.enabled !== true;
    $('intercom').hidden = scenario.components?.intercom?.enabled !== true;
    $('tools').hidden = false;
    $('gps').hidden = !Object.values(scenario.checkpoints).some(point => point.activation === 'position') || state.flags.game_completed;
    if (state.flags.game_completed) stop();
    const puzzles = Object.values(scenario.puzzles);
    $('progress').textContent = state.flags.game_completed ? 'Hra dokončena!' : `Vyřešeno ${Object.values(state.checkpoint_states).filter(point => point.status === 'solved').length}/${puzzles.length}`;
    for (const puzzle of view.puzzles) {
        const card = document.createElement('article');
        card.append(node('h2', puzzle.title), node('p', ({ locked: 'Zamčeno', found: 'Odemčeno', solved: 'Vyřešeno ✓' })[puzzle.status]));
        const point = (scenario.world.checkpoints || []).find(point => point.node_id === scenario.puzzles[puzzle.id].checkpoint_id);
        if (point) {
            const link = node('a', 'Stanoviště v OSM'); link.href = `https://www.openstreetmap.org/?mlat=${point.lat}&mlon=${point.lon}#map=17/${point.lat}/${point.lon}`; link.target = '_blank'; link.rel = 'noopener'; card.append(link);
        }
        if (puzzle.status !== 'locked') { const instructions = node('p', puzzle.instructions); instructions.className = 'instructions'; card.append(instructions); }
        if (puzzle.status === 'found') {
            const form = document.createElement('form'), label = node('label', 'Odpověď'), input = document.createElement('input'), button = node('button', 'Ověřit'), feedback = node('p', '');
            input.required = true; input.autocomplete = 'off'; feedback.setAttribute('role', 'status'); label.append(input); form.append(label, button, feedback);
            form.onsubmit = event => { event.preventDefault(); const result = command('puzzle.submit', { puzzle_id: puzzle.id, answer: input.value }).find(message => message.type === 'puzzle.result'); if (!result?.payload.correct) feedback.textContent = result?.payload.reason || 'Odpověď nesouhlasí.'; };
            card.append(form);
        }
        if (puzzle.fragment) fragments.push(node('li', `${puzzle.title}: ${puzzle.fragment}`));
        cards.push(card);
    }
    $('tasks').replaceChildren(...cards); $('fragments').replaceChildren(...fragments);
}
function showMap() {
    const world = scenario.world || {};
    const points = (world.checkpoints || []).filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lon));
    $('map').hidden = scenario.components?.map?.enabled !== true || !points.length;
    if (!points.length) return;
    const bounds = world.bounds || {west:Math.min(...points.map(point=>point.lon))-.002,east:Math.max(...points.map(point=>point.lon))+.002,south:Math.min(...points.map(point=>point.lat))-.002,north:Math.max(...points.map(point=>point.lat))+.002};
    $('map-point').replaceChildren(...points.map(point => { const option = node('option', point.name || point.node_id); option.value = point.node_id; return option; }));
    const selectPoint = () => {
        const point = points.find(point => point.node_id === $('map-point').value) || points[0];
        const bbox = [bounds.west, bounds.south, bounds.east, bounds.north].join(',');
        $('map-frame').src = `https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(bbox)}&layer=mapnik&marker=${encodeURIComponent(`${point.lat},${point.lon}`)}`;
        $('map-link').href = `https://www.openstreetmap.org/?mlat=${point.lat}&mlon=${point.lon}#map=16/${point.lat}/${point.lon}`;
    };
    $('map-point').onchange = selectPoint;
    selectPoint();
}
async function openScenario(document, savedState) {
    validateCheckpointScenario(document, { playable: true });
    if (offlinePolicy(document) === 'disabled') throw Error('Tato hra lokální engine nepovoluje.');
    stop(); scenario = document;
    $('introduction').textContent = scenario.phases?.[scenario.phase_engine?.initial_phase]?.enter_message?.text || '';
    showMap();
    let saved = savedState;
    if (!saved) { try { saved = JSON.parse(localStorage.getItem(key())); } catch {} }
    state = restoreCheckpointState(scenario, saved);
    state.geo_presence = {}; state.last_position_timestamp = 0;
    $('simulation').hidden = !scenario.testing?.allow_position_simulation;
    $('recipient').replaceChildren(...(scenario.components?.intercom?.channels || []).map(channel => { const option = node('option', channel.label); option.value = channel.id; return option; }));
    $('messages').replaceChildren();
    $('simulation-point').replaceChildren(...(scenario.world.checkpoints || []).map(point => {
        const option = node('option', `${point.name || point.node_id} (${point.lat}, ${point.lon})`);
        option.value = point.node_id; return option;
    }));
    render();
}
async function download(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw Error('Neplatné ID hry.');
    const response = await fetch(`../scenarios/${encodeURIComponent(id)}.json`, { cache: 'no-store' });
    if (!response.ok) throw Error('Definice hry není dostupná.');
    const document = await response.json();
    validateCheckpointScenario(document, { playable: true });
    if (offlinePolicy(document) === 'disabled') throw Error('Tato hra lokální engine nepovoluje.');
    const version = `${document.id}:${document.version}`;
    if (library[version] && JSON.stringify(library[version]) !== JSON.stringify(document)) throw Error('Změněná definice hry musí mít novou verzi.');
    const next = { ...library, [version]: document };
    localStorage.setItem(LIBRARY, JSON.stringify(next)); library = next;
    await openScenario(document); await offlineStatus();
}
function offer(title, action) { const button = node('button', title); button.onclick = () => Promise.resolve(action()).catch(error => $('status').textContent = error.message); $('games').append(button); }
async function offlineStatus() {
    const names = (await caches.keys()).filter(name => name.startsWith('escape-local-shell-'));
    let ready = false;
    for (const name of names) {
        const cache = await caches.open(name);
        const urls = ['./index.html', './player.mjs', './style.css', './manifest.json', '../checkpoint-engine.mjs', '../icon-180.png', '../icon-192.png', '../icon-512.png'];
        if ((await Promise.all(urls.map(url => cache.match(new URL(url, location.href).href)))).every(Boolean)) ready = true;
    }
    $('status').textContent = ready && scenario ? 'Hra i lokální engine jsou připravené pro offline spuštění.' : 'Před odchodem stáhni hru a vyčkej na dokončení offline přípravy.';
}
$('gps').onclick = () => {
    if (watch !== null) { stop(); return; }
    if (!isSecureContext || !navigator.geolocation) { $('position').textContent = 'Poloha vyžaduje HTTPS a podporovaný prohlížeč.'; return; }
    $('gps').textContent = 'Zastavit polohu';
    watch = navigator.geolocation.watchPosition(position => {
        const messages = command('geo.position', { lat: position.coords.latitude, lon: position.coords.longitude, accuracy: position.coords.accuracy, timestamp: position.timestamp });
        $('position').textContent = messages.find(message => message.type === 'geo.result')?.payload.reason || 'Stanoviště odemčeno.';
    }, error => { stop(); $('position').textContent = error.message; }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
};
$('simulate-position').onclick = () => {
    if (!scenario?.testing?.allow_position_simulation) return;
    if (watch !== null) stop();
    const point = scenario.world.checkpoints.find(point => point.node_id === $('simulation-point').value);
    if (!point) return;
    const messages = command('geo.position', {lat: point.lat, lon: point.lon, accuracy: 5, timestamp: Date.now()});
    $('simulation-result').textContent = messages.find(message => message.type === 'geo.result')?.payload.reason || 'Testovací stanoviště odemčeno.';
};
$('message-form').onsubmit = event => {
    event.preventDefault();
    const text = $('message-text').value.trim(); if (!text || !scenario.components?.intercom?.enabled) return;
    const channel = $('recipient').value;
    $('messages').append(node('p', `Ty: ${text}`));
    for (const response of command('player.message', {channel,text})) {
        if (response.type === 'bot.message') $('messages').append(node('p', `${scenario.components.intercom.channels.find(item => item.id === response.payload.channel)?.sender || ''}: ${response.payload.text || ''}`));
    }
    $('message-text').value = '';
};
$('backup').onclick = () => { const url = URL.createObjectURL(new Blob([JSON.stringify(state)], { type: 'application/json' })); const link = node('a', ''); link.href = url; link.download = `${scenario.id}-postup.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
$('restore').onchange = async event => {
    try { const file = event.target.files[0]; if (!file) return; if (file.size > 100000) throw Error('Záloha je příliš velká.'); const saved = JSON.parse(await file.text()); if (saved.scenario_id !== scenario.id || saved.scenario_version !== scenario.version || !saved.checkpoint_states || !saved.flags) throw Error('Záloha nepatří této verzi hry.'); if (confirm('Nahradit postup touto zálohou?')) { await openScenario(scenario, saved); persist(); } } catch (error) { $('storage').textContent = error.message; } event.target.value = '';
};
$('reset').onclick = () => { if (confirm('Smazat postup této hry a začít znovu?')) { stop(); state = newCheckpointState(scenario); persist(); render(); } };
document.addEventListener('visibilitychange', () => { if (document.hidden && state) state.geo_presence = {}; });
async function boot() {
    $('status').textContent = 'Vyber hru s povoleným lokálním enginem.';
    for (const document of Object.values(library)) offer(`${document.title} · uložená verze ${document.version}`, async () => { await openScenario(document); await offlineStatus(); });
    try {
        const response = await fetch('../runtime-catalog.json', { cache: 'no-store' });
        if (response.ok) for (const game of await response.json()) if (['optional', 'required'].includes(game.offline_engine)) offer(`Stáhnout: ${game.title}`, () => download(game.id));
    } catch {}
    if ('serviceWorker' in navigator) {
        await navigator.serviceWorker.register('./sw.js', { scope: './' });
        navigator.serviceWorker.addEventListener('controllerchange', () => offlineStatus().catch(() => {}));
    }
    const id = new URLSearchParams(location.search).get('scenario');
    if (id) {
        try { await download(id); } catch (error) {
            const saved = !navigator.onLine ? Object.values(library).filter(document => document.id === id).at(-1) : null;
            if (saved) { await openScenario(saved); await offlineStatus(); } else throw error;
        }
    } else await offlineStatus();
}
boot().catch(error => $('status').textContent = `Hru nelze otevřít: ${error.message}`);
