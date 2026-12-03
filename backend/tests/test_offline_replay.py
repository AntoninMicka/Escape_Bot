import unittest
from datetime import UTC,datetime,timedelta
from pathlib import Path
from escape_bot.scenario import ScenarioLoader
from escape_bot.game_engine import GameEngine,GameCommand,ActorContext
from escape_bot.command_validation import CommandValidationError
ROOT=Path(__file__).resolve().parents[1]
class OfflineReplayTests(unittest.IsolatedAsyncioTestCase):
    async def test_delayed_offline_answers_complete_on_server_once(self):
        scenario=ScenarioLoader.load_composed(str(ROOT/'content/templates/geo_riddles.json'),str(ROOT/'content/realizations/podhura.json'))
        scenario.data['publication_status']='published'
        for id,puzzle in scenario.data['puzzles'].items(): puzzle.update(content_pending=False,instructions=id,answers=['123456' if id=='final' else id.split('_')[1]],fragment=id)
        engine=GameEngine(scenario);actor=ActorContext(client_id='tester',participant_ids=('tester',),team_mode='solo');base=datetime(2026,11,17,10,tzinfo=UTC)
        started=await engine.apply(None,GameCommand('client.hello',{},operation_id='start'),actor,base)
        snapshot=started.snapshot;sequence=0;at=base
        async def submit(type,payload):
            nonlocal snapshot,sequence,at
            sequence+=1;at+=timedelta(seconds=5)
            event={'version':scenario.data['version'],'type':type,'command':payload,'sequence':sequence,'at':at.timestamp()*1000}
            command=GameCommand('offline.event',event,operation_id=f'event-{sequence}')
            result=await engine.apply(snapshot,command,actor,base+timedelta(hours=2))
            snapshot=result.snapshot
            duplicate=await engine.apply(snapshot,command,actor,base+timedelta(hours=3))
            self.assertTrue(duplicate.replayed);self.assertEqual(duplicate.snapshot,snapshot)
            return result
        for count, point in enumerate(reversed(scenario.data['world']['checkpoints']), 1):
            payload={key:point[key] for key in ('lat','lon')};payload['accuracy']=5
            await submit('geo.position',payload);await submit('geo.position',payload)
            solved = await submit('puzzle.submit',{'puzzle_id':point['node_id'],'answer':point['node_id'].split('_')[1]})
            messages = [message.payload for message in solved.broadcast_messages if message.type == 'bot.message' and message.payload.get('sender') == 'DevilAI']
            self.assertEqual(messages, [scenario.data['checkpoint_messages'][str(count)]])
        final=await submit('puzzle.submit',{'puzzle_id':'final','answer':'123456'})
        self.assertTrue(final.snapshot['state']['flags']['game_completed'])
        self.assertEqual(final.snapshot['state']['flags']['completed_at'],at.isoformat())
        self.assertEqual(final.snapshot['state']['flags']['offline_sequences']['tester']['sequence'],19)
    async def test_replay_cannot_skip_sequence_or_change_version(self):
        scenario=ScenarioLoader.load_composed(str(ROOT/'content/templates/geo_riddles.json'),str(ROOT/'content/realizations/podhura.json'));engine=GameEngine(scenario);actor=ActorContext(client_id='tester');now=datetime(2026,11,17,10,tzinfo=UTC)
        event={'version':scenario.data['version'],'type':'puzzle.submit','command':{'puzzle_id':'final','answer':'123456'},'sequence':2,'at':now.timestamp()*1000}
        with self.assertRaises(CommandValidationError):await engine.apply(None,GameCommand('offline.event',event),actor,now)
