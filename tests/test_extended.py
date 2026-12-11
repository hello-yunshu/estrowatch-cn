import sqlite3, unittest, pathlib, tempfile, os
from engine import build
ROOT=pathlib.Path(__file__).resolve().parents[1]
class Extended(unittest.TestCase):
    def test_counter_idempotent(self):
        db=sqlite3.connect(':memory:'); db.executescript((ROOT/'counter/schema.sql').read_text()); db.execute('INSERT OR IGNORE INTO wishes VALUES (?,?,?)',('a',3,0)); db.execute('INSERT OR IGNORE INTO wishes VALUES (?,?,?)',('a',3,0)); self.assertEqual(db.execute('SELECT count FROM total').fetchone()[0],3)
    def test_counter_bounds(self):
        db=sqlite3.connect(':memory:'); db.executescript((ROOT/'counter/schema.sql').read_text());
        with self.assertRaises(sqlite3.IntegrityError): db.execute('INSERT INTO wishes VALUES (?,?,?)',('a',21,0))
    def test_professional_export(self):
        build.build(); self.assertIn('<base href="../">',(ROOT/'dist/professional/index.html').read_text()); self.assertTrue((ROOT/'dist/products.csv').exists())
