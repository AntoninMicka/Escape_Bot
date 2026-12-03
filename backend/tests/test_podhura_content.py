import json
import unittest
from itertools import permutations
from pathlib import Path

from escape_bot.scenario import ScenarioLoader

ROOT = Path(__file__).resolve().parents[2]


class PodhuraContentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.game = ScenarioLoader.load_composed(
            str(ROOT / 'backend/content/templates/geo_riddles.json'),
            str(ROOT / 'backend/content/realizations/podhura.json'),
        ).data
        cls.sheets = json.loads((ROOT / 'docs/podhura/zdroje/excel-bunky.json').read_text())

    def test_clocks_have_exactly_one_solution_and_produce_the_accepted_code(self):
        solutions = []
        for A, B, C, D, E, F, G, H in permutations(range(1, 9)):
            if C == F + 3 and A == D + 2 and E == C - 1 and B < D and D < F < A and 2 * G == C + H:
                solutions.append((A, B, C, D, E, F, G, H))
        self.assertEqual(len(solutions), 1)
        A, B, C, D, E, F, G, H = solutions[0]
        code = ''.join(str(v) for v in [A + F, C - B, G - D, H - E])
        self.assertEqual(self.game['puzzles']['riddle_4']['answers'], [code])

    def test_chess_has_a_unique_reverse_chain_and_produces_the_four_row_code(self):
        cells = self.sheets['Řešení šachy']
        board = {(x, y): cells[chr(67 + x) + str(y + 3)] for y in range(8) for x in range(8)}
        incoming = {cell: [] for cell in board}
        for (x, y), symbol in board.items():
            if symbol == 'CÍL':
                continue
            if symbol == 'K':
                moves = [(a, b) for a, b in permutations([-2, -1, 1, 2], 2) if abs(a) != abs(b)]
            else:
                n = int(symbol[1])
                moves = [(n, 0), (-n, 0), (0, n), (0, -n)] if symbol[0] == 'V' else [(n, n), (n, -n), (-n, n), (-n, -n)]
            for dx, dy in moves:
                target = x + dx, y + dy
                if target in incoming:
                    incoming[target].append((x, y))
        target = next(cell for cell, value in board.items() if value == 'CÍL')
        self.assertEqual(target, (7, 0))
        path = [target]
        while incoming[path[-1]]:
            self.assertEqual(len(incoming[path[-1]]), 1)
            previous = incoming[path[-1]][0]
            self.assertNotIn(previous, path)
            path.append(previous)
        path.reverse()
        self.assertEqual(len(path) - 1, 14)
        self.assertEqual(self.game['puzzles']['riddle_6']['answers'], [''.join(str(y + 1) for x, y in path[:4])])

    def test_cable_diagram_routes_match_the_solution(self):
        # Read from the original diagram: rows 1..8, columns 1..6. Missing cells continue.
        swaps = {(1, 2), (2, 2), (2, 6), (3, 2), (3, 6), (5, 6), (6, 3), (8, 6)}
        jumps = {(1, 3): 3, (2, 4): 3, (3, 3): 4, (4, 5): -2, (6, 1): -4, (6, 5): 2, (7, 5): -4, (8, 2): -2}
        sockets = [(8, 2), (3, 9), (6, 5), (6, 4), (1, 8), (5, 3), (4, 6), (7, 2)]
        result = []
        for start in [1, 3, 6, 8]:
            row, line = start, 0
            for column in range(1, 7):
                cell = row, column
                if cell in swaps:
                    line = 1 - line
                elif cell in jumps:
                    row += jumps[cell]
                self.assertIn(row, range(1, 9))
            result.append(sockets[row - 1][line])
        self.assertEqual(self.game['puzzles']['riddle_3']['answers'], [''.join(map(str, result))])

    def test_book_matches_all_six_results_and_print_data(self):
        final = self.game['puzzles']['final']
        book = final['reference_book']
        self.assertEqual(book, json.loads((ROOT / 'docs/podhura/kniha-hrisniku.json').read_text()))
        self.assertEqual(len(book), 50)
        self.assertEqual(len({row['id'] for row in book}), 50)
        letters = []
        for node in self.game['checkpoints']['final']['requires']:
            puzzle = self.game['puzzles'][node]
            self.assertFalse(puzzle['content_pending'])
            matches = [row for row in book if row['id'] == puzzle['fragment']]
            self.assertEqual(len(matches), 1)
            row = matches[0]
            letters.append(row['sin'][row['sin_highlight_index']].upper())
        self.assertEqual(final['answers'], [''.join(letters)])

    def test_checkpoints_match_photograph_provenance_and_real_map(self):
        records = json.loads((ROOT / 'docs/podhura/zdroje/checkpointy-gps.json').read_text())
        coverage = self.game['components']['map']['coverage']
        for point in self.game['world']['checkpoints']:
            source = next(r for r in records if r['node_id'] == point['node_id'])
            self.assertEqual((point['lat'], point['lon']), (source['lat'], source['lon']))
            self.assertTrue(coverage['south'] < point['lat'] < coverage['north'])
            self.assertTrue(coverage['west'] < point['lon'] < coverage['east'])
        self.assertTrue(self.game['testing']['allow_position_simulation'])
