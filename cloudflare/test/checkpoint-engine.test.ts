import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { startScenario, applyScenarioCommand, type ScenarioDocument } from '../src/scenario-runtime';
import { newCheckpointState, checkpointCommand } from '../../client/checkpoint-engine.mjs';
describe('data-defined checkpoint games', () => {
  it('uses identical rules and progress on the server and in the phone', async () => {
    const game = await (await env.ASSETS.fetch('https://example.test/scenarios/podhura.json')).json<ScenarioDocument>();
    game.publication_status = 'published';
    game.execution.offline_engine = 'optional';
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
