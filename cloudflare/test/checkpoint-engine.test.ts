import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { startScenario, applyScenarioCommand, type ScenarioDocument } from '../src/scenario-runtime';
import { newCheckpointState, checkpointCommand } from '../../client/checkpoint-engine.mjs';
describe('data-defined checkpoint games', () => {
  it('uses identical rules and progress on the server and in the phone', async () => {
    const game = await (await env.ASSETS.fetch('https://example.test/scenarios/podhura.json')).json<ScenarioDocument>();
    game.publication_status = 'published';
    game.execution.offline_engine = 'optional';
    game.components.map.coverage={south:49.99,north:50.07,west:14.99,east:15.01};
    for (const [i, point] of game.world.checkpoints.entries()) { point.lat = 50 + i / 100; point.lon = 15; }
    for (const [id, puzzle] of Object.entries(game.puzzles) as Array<[string, any]>) {
      puzzle.content_pending = false; puzzle.instructions = id; puzzle.answers = [id]; puzzle.fragment = id === 'final' ? '' : `díl ${id}`;
    }
    const initial = startScenario(game, 0, '2026-11-17T10:00:00.000Z');
    let server = initial.state, phone = newCheckpointState(game, Date.parse('2026-11-17T10:00:00.000Z')), now = Date.parse('2026-11-17T10:00:00.000Z');
    const command = (type: string, payload: Record<string, unknown>) => {
      now += 5000;
      server = applyScenarioCommand(game, server, type, payload, new Date(now).toISOString()).state;
      phone = checkpointCommand(game, phone, type, payload, now).state;
      expect(server.checkpoint_states).toEqual(phone.checkpoint_states);
      expect(server.flags).toEqual(phone.flags);
    };
    for (const point of [...game.world.checkpoints].reverse()) {
      command('geo.position', {lat: point.lat, lon: point.lon, accuracy: 5});
      command('geo.position', {lat: point.lat, lon: point.lon, accuracy: 5});
      command('puzzle.submit', {puzzle_id: point.node_id, answer: point.node_id});
    }
    expect(server.checkpoint_states.final.status).toBe('found');
    command('puzzle.submit', {puzzle_id: 'final', answer: 'final'});
    expect(server.flags.game_completed).toBe(true);
  });
});

it('replays delayed offline events using original time and guards their sequence', async () => {
  const game=await (await env.ASSETS.fetch('https://example.test/scenarios/podhura.json')).json<ScenarioDocument>();
  game.publication_status='published';
  for(const [id,puzzle] of Object.entries(game.puzzles) as Array<[string,any]>) Object.assign(puzzle,{content_pending:false,instructions:id,answers:[id==='final'?'123456':id.split('_')[1]],fragment:id});
  const base=Date.parse('2026-11-17T10:00:00.000Z');let state=startScenario(game,0,new Date(base).toISOString()).state;
  const actor={clientId:'offline-phone',participantIds:['offline-phone'],teamMode:'solo' as const,participantNames:{'offline-phone':'Tester'}};
  let seq=0,at=base;
  const command=(type:string,command:Record<string,unknown>)=>{at+=5000;seq++;const payload={version:game.version,type,command,sequence:seq,at};const result=applyScenarioCommand(game,state,'offline.event',payload,new Date(base+7200000).toISOString(),actor);expect(result.messages.some(message=>message.type==='command.rejected')).toBe(false);state=result.state;return payload;};
  for(const point of [...game.world.checkpoints].reverse()){
    command('geo.position',{lat:point.lat,lon:point.lon,accuracy:5});command('geo.position',{lat:point.lat,lon:point.lon,accuracy:5});command('puzzle.submit',{puzzle_id:point.node_id,answer:point.node_id.split('_')[1]});
  }
  const final=command('puzzle.submit',{puzzle_id:'final',answer:'123456'});
  expect(state.flags.game_completed).toBe(true);expect(state.flags.completed_at).toBe(new Date(at).toISOString());expect(state.flags.offline_sequences['offline-phone'].sequence).toBe(19);
  const duplicate=applyScenarioCommand(game,state,'offline.event',final,new Date(base+7200000).toISOString(),actor);expect(duplicate.messages[0].type).toBe('command.rejected');
});
