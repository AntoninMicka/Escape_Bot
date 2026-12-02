import unittest
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from escape_bot.scenario import ScenarioLoader, validate_execution_settings, validate_checkpoint_navigation
from escape_bot.state_machine import EscapeBotStateMachine
from escape_bot.protocol import Message

ROOT = Path(__file__).resolve().parents[1]
def scenario():
    return ScenarioLoader.load_composed(str(ROOT / 'content/templates/geo_riddles.json'), str(ROOT / 'content/realizations/podhura.json'))

class CheckpointDefinitionTests(unittest.TestCase):
    def test_podhura_is_complete_and_still_rejects_pending_published_content(self):
        game = scenario()
        self.assertEqual(game.data['execution']['offline_engine'], 'required')
        self.assertEqual(len(game.data['world']['checkpoints']), 6)
        self.assertTrue(all(not point['requires'] for id, point in game.data['checkpoints'].items() if id != 'final'))
        self.assertEqual(len(game.data['checkpoints']['final']['requires']), 6)
        self.assertEqual(game.data['publication_status'], 'published')
        validate_execution_settings(game)
        game.data['puzzles']['riddle_1']['content_pending'] = True
        with self.assertRaises(ValueError): validate_execution_settings(game)
        game.data['publication_status'] = 'draft'
        validate_execution_settings(game)
    def test_settings_and_graph_reject_invalid_values(self):
        game = scenario(); game.data['execution']['offline_engine'] = 'typo'
        with self.assertRaises(ValueError): validate_execution_settings(game)
        game = scenario(); game.data['checkpoints']['riddle_1']['requires'] = ['final']
        with self.assertRaises(ValueError): validate_checkpoint_navigation(game)

class CheckpointRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_preview_starts_and_unlocks_without_accepting_pending_answers(self):
        game = scenario()
        game.data['publication_status'] = 'preview'
        game.data['puzzles']['riddle_1']['content_pending'] = True
        current = datetime(2026, 12, 2, 10, tzinfo=UTC)
        machine = EscapeBotStateMachine(game, clock=lambda: current)
        await machine.handle(Message('client.hello', {}))
        for point in game.data['world']['checkpoints']:
            for _ in range(2):
                current += timedelta(seconds=5)
                await machine.handle(Message('geo.position', {**point, 'accuracy':5}))
            self.assertEqual(machine.state.checkpoint_states[point['node_id']]['status'], 'found')
        pending = await machine.handle(Message('puzzle.submit', {'puzzle_id':'riddle_1', 'answer':'7318'}))
        self.assertFalse(pending[0].payload['correct'])
        self.assertIn('doplnění', pending[0].payload['reason'])
        self.assertEqual(machine.state.checkpoint_states['riddle_1']['status'], 'found')
        await machine.handle(Message('puzzle.submit', {'puzzle_id':'riddle_5', 'answer':'3105'}))
        self.assertEqual(machine.state.checkpoint_states['riddle_5']['status'], 'solved')
        self.assertFalse(machine.state.flags.get('game_completed', False))

    async def test_recovered_image_is_presented_and_paloucek_accepts_its_answer(self):
        game = scenario()
        machine = EscapeBotStateMachine(game, clock=lambda: datetime(2026, 12, 2, 10, tzinfo=UTC))
        hidden = next(p for p in machine._state_message().payload['puzzles'] if p['id'] == 'riddle_2')
        self.assertNotIn('image', hidden)
        machine.state.checkpoint_states['riddle_2'] = {'status':'found'}
        visible = next(p for p in machine._state_message().payload['puzzles'] if p['id'] == 'riddle_2')
        self.assertEqual(visible['image'], 'assets/puzzles/podhura/brana-do-pekla.png')
        result = await machine.handle(Message('puzzle.submit', {'puzzle_id':'riddle_2', 'answer':'45938'}))
        self.assertTrue(result[0].payload['correct'])

    async def test_complete_real_game_derives_password_from_the_presented_book(self):
        game = scenario()
        current = datetime(2026, 12, 2, 10, tzinfo=UTC)
        machine = EscapeBotStateMachine(game, clock=lambda: current)
        await machine.handle(Message('client.hello', {}))
        for point in reversed(game.data['world']['checkpoints']):
            for _ in range(2):
                current += timedelta(seconds=5)
                await machine.handle(Message('geo.position', {**point, 'accuracy':5}))
            puzzle = game.data['puzzles'][point['node_id']]
            await machine.handle(Message('puzzle.submit', {'puzzle_id':point['node_id'], 'answer':puzzle['answers'][0]}))
            self.assertEqual(machine.state.checkpoint_states[point['node_id']]['status'], 'solved')
        final = next(p for p in machine._state_message().payload['puzzles'] if p['id'] == 'final')
        book = final['reference_book']
        self.assertEqual(len(book), 50)
        password = ''
        for node in game.data['checkpoints']['final']['requires']:
            record = next(row for row in book if row['id'] == game.data['puzzles'][node]['fragment'])
            password += record['name'][record['highlight_index']]
        await machine.handle(Message('puzzle.submit', {'puzzle_id':'final', 'answer':password}))
        self.assertTrue(machine.state.flags['game_completed'])

    async def test_online_python_runtime_uses_the_same_data_contract(self):
        game = scenario(); game.data['publication_status'] = 'published'; game.data['execution']['offline_engine'] = 'optional'; game.data['components']['map']['coverage']={'south':49.99,'north':50.07,'west':14.99,'east':15.01}
        for i, point in enumerate(game.data['world']['checkpoints']): point.update(lat=50+i/100, lon=15)
        for id, puzzle in game.data['puzzles'].items(): puzzle.update(content_pending=False, instructions=id, answers=[id], fragment='' if id == 'final' else id)
        validate_execution_settings(game)
        current = datetime(2026, 11, 17, 10, tzinfo=UTC)
        machine = EscapeBotStateMachine(game, clock=lambda: current)
        await machine.handle(Message('client.hello', {}))
        early = await machine.handle(Message('puzzle.submit', {'puzzle_id':'final', 'answer':'final'}))
        self.assertFalse(early[0].payload['correct'])
        for point in reversed(game.data['world']['checkpoints']):
            for _ in range(2):
                current += timedelta(seconds=5)
                await machine.handle(Message('geo.position', {**point, 'accuracy':5}))
            self.assertEqual(machine.state.checkpoint_states[point['node_id']]['status'], 'found')
            await machine.handle(Message('puzzle.submit', {'puzzle_id':point['node_id'], 'answer':point['node_id']}))
        self.assertEqual(machine.state.checkpoint_states['final']['status'], 'found')
        await machine.handle(Message('puzzle.submit', {'puzzle_id':'final','answer':'final'}))
        self.assertTrue(machine.state.flags['game_completed'])

class GameComponentTests(unittest.IsolatedAsyncioTestCase):
    def test_podhura_pigpen_reference_is_available_without_points(self):
        game = scenario()
        machine = EscapeBotStateMachine(game, clock=lambda: datetime(2026, 12, 2, 10, tzinfo=UTC))
        self.assertTrue(game.data['components']['cipher_tools']['enabled'])
        self.assertEqual(machine._state_message().payload['cipher_tools'], [
            {'id':'pigpen', 'label':'Polský kříž', 'status':'unlocked', 'unlock_cost':0}
        ])
        self.assertFalse(game.data['puzzles']['riddle_1']['content_pending'])

    def test_component_recipients_are_validated(self):
        game=scenario()
        game.data['components']['intercom']={'enabled':True,'channels':[{'id':'dispatcher','label':'Dispečer','sender':'Dispečer'}]}
        validate_execution_settings(game)
        game.data['components']['intercom']['channels'].append({'id':'dispatcher','label':'Jiný','sender':'Jiný'})
        with self.assertRaises(ValueError): validate_execution_settings(game)

    async def test_disabled_intercom_rejects_messages_and_does_not_block_puzzles(self):
        game=scenario();game.data['components']['intercom']['enabled']=False
        game.data['puzzles']['riddle_1']['content_pending']=False
        machine=EscapeBotStateMachine(game,clock=lambda:datetime(2026,11,17,10,tzinfo=UTC))
        reply=await machine.handle(Message('player.message',{'channel':'general','text':'test'}))
        self.assertEqual(reply[0].type,'command.rejected')
        machine.state.checkpoint_states['riddle_1']={'status':'found'}
        await machine.handle(Message('puzzle.submit',{'puzzle_id':'riddle_1','answer':'7318'}))
        self.assertEqual(machine.state.checkpoint_states['riddle_1']['status'],'solved')

    async def test_custom_intercom_recipient_is_not_tied_to_a_story_character(self):
        game=scenario()
        game.data['components']['intercom']={'enabled':True,'channels':[{'id':'dispatcher','label':'Dispečer','sender':'Dispečer','reply':{'text':'Přijato.'}}]}
        machine=EscapeBotStateMachine(game,clock=lambda:datetime(2026,11,17,10,tzinfo=UTC))
        reply=await machine.handle(Message('player.message',{'channel':'dispatcher','text':'test'}))
        self.assertEqual(reply[0].payload['channel'],'dispatcher')
        self.assertEqual(reply[0].payload['text'],'Přijato.')
