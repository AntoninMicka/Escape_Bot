import json
import unittest
from unittest.mock import patch
from escape_bot import server

class LocalScenarioDownloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_incomplete_podhura_is_not_offered_or_downloadable(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': [], 'event': {}}, clear=False):
            games = json.loads((await server.local_runtime_catalog()).body)
            self.assertNotIn('podhura', [game['id'] for game in games])
            self.assertEqual((await server.local_scenario_document('podhura')).status_code, 404)
    async def test_disabled_or_unknown_game_is_not_downloadable(self):
        with patch.dict(server.runtime_settings, {'disabled_scenario_ids': ['podhura']}, clear=False):
            self.assertEqual((await server.local_scenario_document('podhura')).status_code, 404)
        self.assertEqual((await server.local_scenario_document('unknown')).status_code, 404)
