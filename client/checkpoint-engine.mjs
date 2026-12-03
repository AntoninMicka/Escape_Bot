import {validateOfflineMap} from './offline-contract.mjs';
// Shared deterministic rules for data-defined checkpoint/answer games.
// No browser APIs, network, game names or fixed puzzle counts in this module.
const clone = value => JSON.parse(JSON.stringify(value));
const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
export function offlinePolicy(scenario) {
    const policy = scenario.execution?.offline_engine ?? 'disabled';
    if (!['disabled', 'optional', 'required'].includes(policy)) throw Error('Neplatné nastavení offline enginu.');
    return policy;
}
export function validateCheckpointScenario(scenario, { playable = false } = {}) {
    offlinePolicy(scenario);
    validateGameComponents(scenario);
    if (scenario.execution?.ruleset !== 'checkpoints-v1') throw Error('Nepodporovaná pravidla lokálního enginu.');
    if (!scenario.id || !scenario.version || !scenario.checkpoints || !scenario.puzzles) throw Error('Scénáři chybí identita, verze nebo uzly.');
    if (!['draft', 'preview', 'published'].includes(scenario.publication_status ?? 'published')) throw Error('Neplatný stav publikace.');
    const draft = scenario.publication_status === 'draft';
    if (playable && draft) throw Error('Hra čeká na doplnění zadání a poloh.');
    const pending = new Set(), visited = new Set();
    function visit(id) {
        if (!scenario.checkpoints[id]) throw Error(`Neznámá závislost ${id}.`);
        if (pending.has(id)) throw Error('Cyklické závislosti stanovišť.');
        if (visited.has(id)) return;
        pending.add(id);
        for (const required of scenario.checkpoints[id].requires || []) visit(required);
        pending.delete(id); visited.add(id);
    }
    for (const [id, checkpoint] of Object.entries(scenario.checkpoints)) {
        visit(id);
        const puzzle = scenario.puzzles[checkpoint.puzzle_id];
        if (!puzzle || puzzle.checkpoint_id !== id || (scenario.puzzle_components?.[puzzle.type]?.adapter || puzzle.type) !== 'answer') throw Error(`Neplatná hádanka stanoviště ${id}.`);
        const point = (scenario.world?.checkpoints || []).find(point => point.node_id === id);
        if (!draft || playable) {
            const pendingPreview = scenario.publication_status === 'preview' && puzzle.content_pending;
            if (!puzzle.instructions?.trim() || (!pendingPreview && (puzzle.content_pending || !puzzle.answers?.length || puzzle.answers.some(answer => !normalize(answer))))) throw Error(`Stanovišti ${id} chybí zadání nebo řešení.`);
            if (!pendingPreview && puzzle.fragment_required && !puzzle.fragment?.trim()) throw Error(`Stanovišti ${id} chybí díl společného řešení.`);
            if (checkpoint.activation === 'position' && (!point || !Number.isFinite(point.lat) || Math.abs(point.lat) > 90 || !Number.isFinite(point.lon) || Math.abs(point.lon) > 180 || !Number.isFinite(point.radius_m) || point.radius_m <= 0)) throw Error(`Stanovišti ${id} chybí platná poloha.`);
        }
        if (!['position', 'automatic'].includes(checkpoint.activation)) throw Error(`Neplatná aktivace ${id}.`);
    }
    const rules = scenario.world?.position_unlock;
    if (!rules || !Number.isFinite(rules.accuracy_required_m) || rules.accuracy_required_m <= 0 || !Number.isFinite(rules.dwell_seconds) || rules.dwell_seconds < 0) throw Error('Neplatná pravidla přesnosti polohy.');
    if (!Object.values(scenario.puzzles).some(puzzle => puzzle.completes_game)) throw Error('Chybí dokončovací úloha.');
    return scenario;
}
export function newCheckpointState(scenario, now = Date.now()) {
    validateCheckpointScenario(scenario, { playable: true });
    const state = { scenario_id: scenario.id, scenario_version: scenario.version, phase: scenario.phase_engine?.initial_phase || 'playing', score: 1000, flags: { ...clone(scenario.phase_engine?.initial_flags || {}), operations_started_at: new Date(now).toISOString() }, last_activity_at: new Date(now).toISOString(), event_history: [], checkpoint_states: {}, inventory: [], puzzle_attempts: {}, hints_used: {}, geo_presence: {}, last_position_timestamp: 0 };
    activateAutomatic(scenario, state);
    return state;
}
function activateAutomatic(scenario, state) {
    for (const [id, checkpoint] of Object.entries(scenario.checkpoints)) {
        if (checkpoint.activation === 'automatic' && !state.checkpoint_states[id] && (checkpoint.requires || []).every(required => state.checkpoint_states[required]?.status === 'solved')) state.checkpoint_states[id] = { status: 'found' };
    }
}
export function checkpointView(scenario, state) {
    return {
        ...clone(state),
        cipher_tools: Object.entries(scenario.cipher_tools || {}).map(([id, tool]) => ({
            id,
            label: tool.label || id,
            status: scenario.cipher_tools_access === 'all' || tool.default_unlocked || (state.unlocked_cipher_tools || []).includes(id) ? 'unlocked' : 'available_for_points',
            unlock_cost: Number(tool.unlock_cost || 0),
        })),
        puzzles: Object.entries(scenario.puzzles).map(([id, puzzle]) => {
            const status = state.checkpoint_states[puzzle.checkpoint_id]?.status || 'locked';
            return { id, found_at: state.checkpoint_states[puzzle.checkpoint_id]?.found_at || null, title: puzzle.title, type: puzzle.type, adapter: scenario.puzzle_components?.[puzzle.type]?.adapter || puzzle.type, status, ...(status !== 'locked' ? { instructions: puzzle.instructions, image: puzzle.image || null, reference_book: clone(puzzle.reference_book || []) } : {}), ...(status === 'solved' ? { fragment: puzzle.fragment || '' } : {}) };
        }),
    };
}
export function unlockCipherTool(scenario, state, payload) {
    const id = String(payload.tool_id || '').trim();
    const tool = Object.hasOwn(scenario.cipher_tools || {}, id) ? scenario.cipher_tools[id] : null;
    const result = payload => ({type: 'cipher_tool.result', payload});
    if (!tool) return {state, messages: [result({success: false, reason: 'Neznámá pomůcka.'})]};
    const unlocked = new Set(state.unlocked_cipher_tools || []);
    if (scenario.cipher_tools_access === 'all' || tool.default_unlocked || unlocked.has(id)) {
        return {state, messages: [result({success: true, tool_id: id, charged: 0})]};
    }
    const cost = Math.max(0, Math.trunc(Number(tool.unlock_cost) || 0));
    if (!Number.isFinite(cost) || state.score < cost) return {state, messages: [result({success: false, reason: 'Nedostatek bodů.'})]};
    state.score -= cost;
    unlocked.add(id);
    state.unlocked_cipher_tools = [...unlocked];
    state.paid_cipher_tools = [...new Set([...(state.paid_cipher_tools || []), id])];
    return {state, messages: [result({success: true, tool_id: id, charged: cost}), {type: 'score.update', payload: {score: state.score, penalty: cost, reason: 'cipher_tool'}}]};
}
export function checkpointCommand(scenario, previous, type, payload = {}, now = Date.now()) {
    validateCheckpointScenario(scenario, { playable: true });
    const state = clone(previous);
    state.last_activity_at = new Date(now).toISOString();
    if (type !== 'geo.position') state.event_history = [...(state.event_history || []), {at: state.last_activity_at, type, details: {puzzle_id: payload.puzzle_id || ''}}].slice(-500);
    const messages = [];
    const result = (type, payload) => messages.push({ type, payload });
    if (state.flags.game_completed) return { state, messages };
    if (state.flags.administratively_ended) return { state, messages: [{ type: 'command.rejected', payload: { reason: 'Hra je ukončena správcem.' } }] };
    if (type === 'cipher_tool.unlock') return unlockCipherTool(scenario, state, payload);
    if (type === 'player.message') {
        const component = scenario.components?.intercom;
        const channel = component?.enabled && component.channels.find(channel => channel.id === (payload.channel || 'general'));
        if (!channel) result('command.rejected', {reason:'Adresát interkomu není v této hře dostupný.'});
        else if (channel.reply) result('bot.message', {...channel.reply, channel:channel.id});
    } else if (type === 'geo.position') {
        const { lat, lon, accuracy, timestamp = now } = payload;
        const rules = scenario.world.position_unlock;
        if (![lat, lon, accuracy, timestamp].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || accuracy < 0 || accuracy > rules.accuracy_required_m || timestamp <= state.last_position_timestamp || timestamp > now + 1000 || now - timestamp > 15000) {
            state.geo_presence = {};
            result('geo.result', { accepted: false, reason: 'Poloha je nepřesná, neplatná nebo zastaralá.' });
        } else {
            state.last_position_timestamp = timestamp;
            let unlocked = false;
            for (const [id, checkpoint] of Object.entries(scenario.checkpoints)) {
                if (checkpoint.activation !== 'position' || state.checkpoint_states[id]) continue;
                const point = scenario.world.checkpoints.find(point => point.node_id === id);
                if (distanceMeters({ lat, lon }, point) > point.radius_m || !(checkpoint.requires || []).every(required => state.checkpoint_states[required]?.status === 'solved')) { delete state.geo_presence[id]; continue; }
                const old = state.geo_presence[id];
                const first = old && timestamp - old.last <= 15000 ? old.first : timestamp;
                state.geo_presence[id] = { first, last: timestamp };
                if (timestamp - first < rules.dwell_seconds * 1000) continue;
                state.checkpoint_states[id] = { status: 'found', found_at: now };
                delete state.geo_presence[id];
                unlocked = true;
                result('geo.result', { accepted: true, checkpoint_id: id });
            }
            if (!unlocked) result('geo.result', { accepted: false, reason: 'Přibliž se ke stanovišti a vyčkej na potvrzení polohy.' });
        }
    } else if (type === 'puzzle.submit') {
        const puzzle = scenario.puzzles[payload.puzzle_id];
        const checkpoint = puzzle && state.checkpoint_states[puzzle.checkpoint_id];
        if (puzzle?.content_pending) result('puzzle.result', { correct: false, puzzle_id: payload.puzzle_id, reason: 'Zadání čeká na doplnění.' });
        else if (!checkpoint || !(scenario.checkpoints[puzzle.checkpoint_id].requires || []).every(id => state.checkpoint_states[id]?.status === 'solved')) result('puzzle.result', { correct: false, reason: 'Úloha zatím není odemčená.' });
        else if (checkpoint.status === 'solved') result('puzzle.result', { correct: true, puzzle_id: payload.puzzle_id, already_solved: true });
        else {
            state.puzzle_attempts[payload.puzzle_id] = (state.puzzle_attempts[payload.puzzle_id] || 0) + 1;
            const correct = puzzle.answers.some(answer => normalize(answer) === normalize(payload.answer));
            result('puzzle.result', { correct, puzzle_id: payload.puzzle_id });
            if (correct) {
                checkpoint.status = 'solved'; checkpoint.solved_at = now;
                if (puzzle.fragment) state.inventory.push(puzzle.fragment);
                if (puzzle.success_message) result('bot.message', puzzle.success_message);
                if (!puzzle.completes_game) {
                    const count = Object.values(scenario.puzzles).filter(item => !item.completes_game && state.checkpoint_states[item.checkpoint_id]?.status === 'solved').length;
                    const message = scenario.checkpoint_messages?.[count];
                    if (message) result('bot.message', clone(message));
                }
                activateAutomatic(scenario, state);
                if (puzzle.completes_game) {
                    state.flags.game_completed = true; state.flags.completed_at = new Date(now).toISOString();
                    state.phase = scenario.phase_engine?.completion_phase || 'complete';
                    result('game.complete', { score: state.score, completed_at: state.flags.completed_at });
                }
            }
        }
    } else result('command.rejected', { reason: `Příkaz ${type} není podporován pravidly checkpoints-v1.` });
    return { state, messages };
}
export function distanceMeters(a, b) {
    const rad = value => value * Math.PI / 180;
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
    return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function restoreCheckpointState(scenario, saved) {
    const fresh = newCheckpointState(scenario);
    if (!saved) return fresh;
    if (saved.scenario_id !== scenario.id || saved.scenario_version !== scenario.version || !saved.checkpoint_states || typeof saved.checkpoint_states !== 'object') throw Error('Postup nepatří této verzi hry.');
    for (const [id, progress] of Object.entries(saved.checkpoint_states)) {
        if (!scenario.checkpoints[id] || !['found', 'solved'].includes(progress?.status)) throw Error('Záloha obsahuje neplatný stav úlohy.');
        if (!(scenario.checkpoints[id].requires || []).every(required => saved.checkpoint_states[required]?.status === 'solved')) throw Error('Záloha porušuje závislosti úloh.');
    }
    fresh.checkpoint_states = clone(saved.checkpoint_states);
    fresh.unlocked_cipher_tools = (saved.unlocked_cipher_tools || []).filter(id => Object.hasOwn(scenario.cipher_tools || {}, id));
    fresh.paid_cipher_tools = (saved.paid_cipher_tools || []).filter(id => fresh.unlocked_cipher_tools.includes(id));
    fresh.score = Number.isFinite(saved.score) ? saved.score : fresh.score;
    fresh.puzzle_attempts = Object.fromEntries(Object.keys(scenario.puzzles).map(id => [id, Math.max(0, Number(saved.puzzle_attempts?.[id]) || 0)]));
    fresh.inventory = Object.values(scenario.puzzles).filter(puzzle => fresh.checkpoint_states[puzzle.checkpoint_id]?.status === 'solved' && puzzle.fragment).map(puzzle => puzzle.fragment);
    fresh.flags.game_completed = Object.values(scenario.puzzles).some(puzzle => puzzle.completes_game && fresh.checkpoint_states[puzzle.checkpoint_id]?.status === 'solved');
    if (fresh.flags.game_completed) { fresh.phase = scenario.phase_engine?.completion_phase || 'complete'; fresh.flags.completed_at = saved.flags?.completed_at; }
    activateAutomatic(scenario, fresh);
    return fresh;
}

export function validateGameComponents(scenario) {
    const components = scenario.components || {};
    if (typeof components !== 'object' || Array.isArray(components)) throw Error('Komponenty hry musí být objekt.');
    for (const [name, component] of Object.entries(components)) {
        if (!component || typeof component !== 'object' || typeof component.enabled !== 'boolean') throw Error(`Komponenta ${name} musí mít přepínač enabled.`);
    }
    const intercom = components.intercom;
    if (intercom?.enabled) {
        if (!Array.isArray(intercom.channels) || !intercom.channels.length) throw Error('Zapnutý interkom potřebuje adresáty.');
        const ids = new Set();
        for (const channel of intercom.channels) {
            if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(channel.id) || ids.has(channel.id) || !channel.label || !channel.sender) throw Error('Neplatný nebo duplicitní adresát interkomu.');
            ids.add(channel.id);
        }
    }
    validateOfflineMap(scenario);
    return scenario;
}
