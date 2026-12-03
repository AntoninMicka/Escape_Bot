import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { offlinePolicy, validateCheckpointScenario, newCheckpointState, checkpointCommand, restoreCheckpointState } from '../checkpoint-engine.mjs';
const draft = JSON.parse(await readFile(new URL('../../cloudflare/dist/scenarios/podhura.json', import.meta.url)));
function fixture(count = 6, policy = 'required') {
    const game = structuredClone(draft);
    game.publication_status = 'published'; game.execution.offline_engine = policy;
    const ids = Object.keys(game.checkpoints).filter(id => id !== 'final').slice(0, count);
    for (const id of Object.keys(game.checkpoints)) if (id !== 'final' && !ids.includes(id)) { delete game.checkpoints[id]; delete game.puzzles[id]; }
    game.scenario_flow = game.scenario_flow.filter(node => node.id === 'final' || ids.includes(node.id));
    game.world.checkpoints = game.world.checkpoints.filter(point => ids.includes(point.node_id));
    game.checkpoints.final.requires = ids;
    game.components.map.coverage={south:49.99,north:50.07,west:14.99,east:15.01};
    for (const [index, point] of game.world.checkpoints.entries()) { point.lat = 50 + index / 100; point.lon = 15; }
    for (const [id, puzzle] of Object.entries(game.puzzles)) Object.assign(puzzle, { content_pending: false, instructions: `Test ${id}`, answers: [`řešení ${id}`], fragment: id === 'final' ? '' : `díl ${id}` });
    return validateCheckpointScenario(game, { playable: true });
}
function* permutations(values) {
    if (!values.length) { yield []; return; }
    for (const item of values) for (const tail of permutations(values.filter(value => value !== item))) yield [item, ...tail];
}
let now = 100000;
function run(game, state, type, payload) { now += 5000; return checkpointCommand(game, state, type, payload, now); }
function visit(game, state, id) {
    const point = game.world.checkpoints.find(point => point.node_id === id);
    let result = run(game, state, 'geo.position', { ...point, accuracy: 5 });
    return run(game, result.state, 'geo.position', { ...point, accuracy: 5 });
}
test('draft loads for authoring but cannot run; missing setting defaults to disabled', () => {
    const unpublished = structuredClone(draft); unpublished.publication_status = 'draft';
    validateCheckpointScenario(unpublished);
    assert.throws(() => newCheckpointState(unpublished));
    assert.equal(offlinePolicy({}), 'disabled');
    assert.throws(() => offlinePolicy({ execution: { offline_engine: 'typo' } }));
});
test('six data-defined tasks accept every one of 720 orders and gate the final', () => {
    const game = fixture();
    for (const order of permutations(game.world.checkpoints.map(point => point.node_id))) {
        let state = newCheckpointState(game);
        assert.equal(run(game, state, 'puzzle.submit', { puzzle_id: 'final', answer: 'řešení final' }).messages[0].payload.correct, false);
        for (const id of order) {
            assert.equal(run(game, state, 'puzzle.submit', { puzzle_id: id, answer: `řešení ${id}` }).messages[0].payload.correct, false);
            state = visit(game, state, id).state;
            const wrong = run(game, state, 'puzzle.submit', { puzzle_id: id, answer: 'wrong' }); assert.equal(wrong.messages[0].payload.correct, false);
            const solved = run(game, wrong.state, 'puzzle.submit', { puzzle_id: id, answer: ` RESENI  ${id} ` }); assert.equal(solved.messages[0].payload.correct, true); state = solved.state;
        }
        assert.equal(state.checkpoint_states.final.status, 'found');
        const final = run(game, state, 'puzzle.submit', { puzzle_id: 'final', answer: 'reseni final' });
        assert.equal(final.state.flags.game_completed, true);
        assert.equal(final.state.inventory.length, 6);
        assert.equal(restoreCheckpointState(game, JSON.parse(JSON.stringify(final.state))).flags.game_completed, true);
    }
});
test('the same engine runs another game with two tasks and each execution setting', () => {
    for (const policy of ['disabled', 'optional', 'required']) {
        const game = fixture(2, policy); game.id = 'another-game';
        let state = newCheckpointState(game);
        for (const point of game.world.checkpoints) state = visit(game, state, point.node_id).state;
        state = restoreCheckpointState(game, state);
        for (const point of [...game.world.checkpoints].reverse()) state = run(game, state, 'puzzle.submit', { puzzle_id: point.node_id, answer: `reseni ${point.node_id}` }).state;
        assert.equal(run(game, state, 'puzzle.submit', { puzzle_id: 'final', answer: 'reseni final' }).state.flags.game_completed, true);
    }
});
test('GNSS dwell resets after inaccurate, stale, outside and interrupted samples', () => {
    const game = fixture(1); let state = newCheckpointState(game);
    const point = game.world.checkpoints[0]; let time = 100000;
    const fix = (accuracy = 5, lat = point.lat, timestamp = time) => { const result = checkpointCommand(game, state, 'geo.position', { lat, lon: point.lon, accuracy, timestamp }, time); state = result.state; time += 3000; return result; };
    fix(); fix(100); fix(); assert.equal(state.checkpoint_states.riddle_1, undefined);
    fix(5, 0); fix(); fix(5, point.lat, time - 20000); fix();
    assert.equal(state.checkpoint_states.riddle_1, undefined);
    time += 20000; fix(); assert.equal(state.checkpoint_states.riddle_1, undefined);
    assert.equal(fix().state.checkpoint_states.riddle_1.status, 'found');
});
test('cycles, incomplete published games and incompatible restore fail explicitly', () => {
    const cyclic = fixture(); cyclic.checkpoints.riddle_1.requires = ['final']; assert.throws(() => validateCheckpointScenario(cyclic));
    const missing = fixture(); missing.world.checkpoints[0].lat = null; assert.throws(() => newCheckpointState(missing));
    const game = fixture(); assert.throws(() => restoreCheckpointState(game, { scenario_id: 'other', scenario_version: '1' }));
});

test('intercom recipients and enabled state come entirely from game components', () => {
    const game = fixture(2);
    game.components.intercom = {enabled:true,channels:[{id:'dispatcher',label:'Dispečer',sender:'Stanoviště dispečera',reply:{text:'Přijato.'}}]};
    let state = newCheckpointState(game);
    const reply = run(game,state,'player.message',{channel:'dispatcher',text:'Test'});
    assert.equal(reply.messages[0].payload.channel,'dispatcher');
    assert.equal(reply.messages[0].payload.text,'Přijato.');
    assert.equal(run(game,state,'player.message',{channel:'captain',text:'Test'}).messages[0].type,'command.rejected');
    game.components.intercom.enabled = false;
    assert.equal(run(game,state,'player.message',{channel:'dispatcher',text:'Test'}).messages[0].type,'command.rejected');
    state=visit(game,state,'riddle_1').state;
    assert.equal(run(game,state,'puzzle.submit',{puzzle_id:'riddle_1',answer:'reseni riddle_1'}).messages[0].payload.correct,true);
});


test('game component names map to generic adapters without hardcoded puzzle IDs', () => {
    const game=fixture(1);
    game.puzzle_components.witness_statement={adapter:'answer'};
    game.puzzles.riddle_1.type='witness_statement';
    let state=newCheckpointState(game);
    state=visit(game,state,'riddle_1').state;
    assert.equal(run(game,state,'puzzle.submit',{puzzle_id:'riddle_1',answer:'reseni riddle_1'}).messages[0].payload.correct,true);
});

test('Podhura preview starts, unlocks locations and only accepts finished puzzles', () => {
    const game = structuredClone(draft);
    game.publication_status = 'preview';
    game.puzzles.riddle_1.content_pending = true;
    game.puzzles.final.content_pending = true;
    game.puzzles.final.answers = [];
    let state = newCheckpointState(game, now);
    for (const point of game.world.checkpoints) state = visit(game, state, point.node_id).state;
    assert.equal(state.checkpoint_states.riddle_3.status, 'found');
    for (const id of ['riddle_1', 'final']) {
        const result = run(game, state, 'puzzle.submit', {puzzle_id:id, answer:game.puzzles[id].answers[0] || ''});
        assert.equal(result.messages[0].payload.correct, false);
        assert.match(result.messages[0].payload.reason, /doplnění/);
        assert.deepEqual(result.state.puzzle_attempts, state.puzzle_attempts);
        assert.ok(!result.state.flags.game_completed);
    }
    state = run(game, state, 'puzzle.submit', {puzzle_id:'riddle_5', answer:'3105'}).state;
    assert.equal(state.checkpoint_states.riddle_5.status, 'solved');
    const published = structuredClone(game); published.publication_status = 'published';
    assert.throws(() => newCheckpointState(published));
    const unmarked = structuredClone(game); unmarked.puzzles.final.content_pending = false;
    assert.throws(() => newCheckpointState(unmarked));
    const missingPosition = structuredClone(game); delete missingPosition.world.checkpoints[0].lat;
    assert.throws(() => newCheckpointState(missingPosition));
});

test('Podhura offers its pigpen reference from the start and after offline restore', async () => {
    const {checkpointView} = await import('../checkpoint-engine.mjs');
    const initial = newCheckpointState(draft);
    const expected = [{id:'pigpen', label:'Polský kříž', status:'unlocked', unlock_cost:0}];
    assert.equal(draft.components.cipher_tools.enabled, true);
    assert.deepEqual(checkpointView(draft, initial).cipher_tools, expected);
    assert.deepEqual(checkpointView(draft, restoreCheckpointState(draft, initial)).cipher_tools, expected);
    assert.equal(draft.puzzles.riddle_1.content_pending, false);
});

test('recovered Podhura puzzle images are revealed after unlocking and cached as game assets', async () => {
    const {checkpointView} = await import('../checkpoint-engine.mjs');
    let state = newCheckpointState(draft, now);
    assert.ok(!checkpointView(draft, state).puzzles.find(p => p.id === 'riddle_2').image);
    for (const id of ['riddle_1','riddle_2','riddle_6']) {
        state = visit(draft, state, id).state;
        const puzzle = checkpointView(draft, state).puzzles.find(p => p.id === id);
        assert.equal(puzzle.image, draft.puzzles[id].image);
        assert.ok(draft.assets.includes(puzzle.image));
        const compiled = await readFile(new URL(`../../cloudflare/dist/${puzzle.image}`, import.meta.url));
        const original = await readFile(new URL(`../${puzzle.image}`, import.meta.url));
        assert.deepEqual(compiled, original);
    }
    state = run(draft, state, 'puzzle.submit', {puzzle_id:'riddle_2', answer:'45938'}).state;
    assert.equal(state.checkpoint_states.riddle_2.status, 'solved');
});

test('complete Podhura solves its six real ciphers and derives the final password from the book', async () => {
    const {checkpointView} = await import('../checkpoint-engine.mjs');
    assert.equal(draft.publication_status, 'published');
    assert.equal(draft.testing.allow_position_simulation, true);
    let state = newCheckpointState(draft, now);
    assert.equal(checkpointView(draft, state).puzzles.find(p => p.id === 'final').reference_book, undefined);
    for (const point of [...draft.world.checkpoints].reverse()) {
        state = visit(draft, state, point.node_id).state;
        assert.ok(!draft.puzzles[point.node_id].content_pending);
        state = run(draft, state, 'puzzle.submit', {puzzle_id:point.node_id, answer:draft.puzzles[point.node_id].answers[0]}).state;
        assert.equal(state.checkpoint_states[point.node_id].status, 'solved');
    }
    const book = checkpointView(draft, state).puzzles.find(p => p.id === 'final').reference_book;
    assert.equal(book.length, 50);
    const password = draft.checkpoints.final.requires.map(id => {
        const entry = book.find(row => row.id === draft.puzzles[id].fragment);
        assert.ok(entry);
        return entry.sin[entry.sin_highlight_index];
    }).join('');
    state = run(draft, state, 'puzzle.submit', {puzzle_id:'final', answer:password}).state;
    assert.equal(state.flags.game_completed, true);
    assert.equal(restoreCheckpointState(draft, state).flags.game_completed, true);
});

test('one GPS test click unlocks a real checkpoint after dwell and switching targets cancels the old confirmation', async () => {
    const {runInNewContext} = await import('node:vm');
    const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const source = html.slice(html.indexOf('        function simulateGeoPosition(index) {'), html.indexOf('        function startGeoTracking()'));
    const game = structuredClone(draft);
    let at = 100000;
    let state = newCheckpointState(game, at);
    const timers = new Map();
    let sequence = 0;
    const context = {
        latestScenarioProgress:{scenario_id:game.id, world:game.world, testing:game.testing},
        localMap:null,
        geoWatchId:42,
        navigator:{geolocation:{clearWatch:id=>assert.equal(id,42)}},
        Date:{now:()=>at},
        setTimeout:(callback,delay)=>{timers.set(++sequence,{callback,delay});return sequence;},
        clearTimeout:id=>timers.delete(id),
        sendGameCommand:(type,payload)=>{state=checkpointCommand(game,state,type,payload,at).state;},
    };
    runInNewContext(source, context);
    context.simulateGeoPosition(0);
    assert.equal(context.geoWatchId, null);
    assert.equal(state.checkpoint_states.riddle_1, undefined);
    const first = [...timers.values()][0];
    at += first.delay; first.callback(); timers.clear();
    assert.equal(state.checkpoint_states.riddle_1.status, 'found');
    at += 100;
    context.simulateGeoPosition(1);
    at += 100;
    context.simulateGeoPosition(2);
    assert.equal(timers.size, 1);
    const last = [...timers.values()][0];
    at += last.delay; last.callback(); timers.clear();
    assert.equal(state.checkpoint_states.riddle_2, undefined);
    assert.equal(state.checkpoint_states.riddle_3.status, 'found');
    context.latestScenarioProgress.testing = {allow_position_simulation:false};
    context.simulateGeoPosition(4);
    assert.equal(timers.size, 0);
});

test('cipher unlock charges once, rejects unknown and unaffordable tools, and survives restore', async () => {
    const {checkpointView} = await import('../checkpoint-engine.mjs');
    const game = fixture();
    game.cipher_tools = {pigpen: {label:'Polský kříž', unlock_cost:20}};
    let state = newCheckpointState(game, now);
    const rejected = run(game, state, 'cipher_tool.unlock', {tool_id:'unknown'});
    assert.equal(rejected.messages[0].payload.success, false);
    const unlocked = run(game, state, 'cipher_tool.unlock', {tool_id:'pigpen'});
    assert.equal(unlocked.messages[0].payload.charged, 20);
    assert.equal(state.score, 1000);
    state = unlocked.state;
    assert.equal(state.score, 980);
    const repeated = run(game, state, 'cipher_tool.unlock', {tool_id:'pigpen'});
    assert.equal(repeated.messages[0].payload.charged, 0);
    assert.equal(repeated.state.score, 980);
    const restored = restoreCheckpointState(game, state);
    assert.equal(checkpointView(game, restored).cipher_tools[0].status, 'unlocked');
    assert.equal(restored.score, 980);
    const poor = run(game, {...newCheckpointState(game, now), score:0}, 'cipher_tool.unlock', {tool_id:'pigpen'});
    assert.equal(poor.messages[0].payload.success, false);
    game.cipher_tools.pigpen.default_unlocked = true;
    assert.equal(run(game, newCheckpointState(game, now), 'cipher_tool.unlock', {tool_id:'pigpen'}).messages[0].payload.charged, 0);
});

test('DevilAI milestones follow solved count in any order, survive reload and do not repeat', () => {
    let state = newCheckpointState(draft, now);
    const ids = ['riddle_6','riddle_2','riddle_5','riddle_1','riddle_4','riddle_3'];
    const texts = [];
    for (const [index, id] of ids.entries()) {
        state = visit(draft, state, id).state;
        const wrong = run(draft, state, 'puzzle.submit', {puzzle_id:id, answer:'wrong'});
        assert.ok(!wrong.messages.some(message => message.payload.sender === 'DevilAI'));
        const result = run(draft, wrong.state, 'puzzle.submit', {puzzle_id:id, answer:draft.puzzles[id].answers[0]});
        const messages = result.messages.filter(message => message.payload.sender === 'DevilAI');
        assert.deepEqual(messages.map(message => message.payload), [draft.checkpoint_messages[index + 1]]);
        texts.push(messages[0].payload.text);
        state = restoreCheckpointState(draft, result.state);
        const repeated = run(draft, state, 'puzzle.submit', {puzzle_id:id, answer:draft.puzzles[id].answers[0]});
        assert.ok(!repeated.messages.some(message => message.payload.sender === 'DevilAI'));
    }
    assert.equal(new Set(texts).size, 6);
    const final = run(draft, state, 'puzzle.submit', {puzzle_id:'final', answer:draft.puzzles.final.answers[0]});
    assert.ok(final.state.flags.game_completed);
    assert.ok(!final.messages.some(message => message.payload.sender === 'DevilAI'));
});
