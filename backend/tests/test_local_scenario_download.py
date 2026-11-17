import json
import unittest
from unittest.mock import patch
from escape_bot import server

class LocalScenarioDownloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_published_test_game_is_downloadable_with_disabled_local_engine(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': [], 'event': {}}, clear=False):
            catalog = await server.local_runtime_catalog()
            games = json.loads(catalog.body)
            self.assertEqual(next(game for game in games if game['id'] == 'podhura')['offline_engine'], 'required')
            document = await server.local_scenario_document('podhura')
            self.assertEqual(document.status_code, 200)
            data = json.loads(document.body)
            self.assertEqual(data['puzzles']['final']['answers'], ['123456'])
            self.assertEqual(len(data['world']['checkpoints']), 6)
    async def test_disabled_or_unknown_game_is_not_downloadable(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': ['podhura']}, clear=False):
            self.assertEqual((await server.local_scenario_document('podhura')).status_code, 404)
        self.assertEqual((await server.local_scenario_document('unknown')).status_code, 404)
