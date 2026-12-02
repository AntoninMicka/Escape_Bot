import json
import unittest
from unittest.mock import patch
from escape_bot import server

class LocalScenarioDownloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_podhura_is_offered_and_downloadable(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': [], 'event': {}}, clear=False):
            games = json.loads((await server.local_runtime_catalog()).body)
            self.assertIn('podhura', [game['id'] for game in games])
            document = await server.local_scenario_document('podhura')
            self.assertEqual(document.status_code, 200)
            data = json.loads(document.body)
            self.assertEqual(data['publication_status'], 'published')
            self.assertEqual(data['puzzles']['final']['answers'], ['BRANOU'])
    async def test_disabled_or_unknown_game_is_not_downloadable(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': ['podhura']}, clear=False):
            self.assertEqual((await server.local_scenario_document('podhura')).status_code, 404)
        self.assertEqual((await server.local_scenario_document('unknown')).status_code, 404)
