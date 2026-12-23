"""Run on Linux with python3 tests/quant_demo_backup_test.py and /usr/bin/sqlite3."""
import gzip
import importlib.util
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / 'scripts/ops/quant-demo-backup.py'
spec = importlib.util.spec_from_file_location('maintenance', str(script))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)


class BackupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / 'backups'
        self.root.mkdir()
        self.db = self.base / 'demo.db'
        self.conn = sqlite3.connect(str(self.db))
        self.addCleanup(self.conn.close)
        self.conn.executescript('PRAGMA journal_mode=WAL; CREATE TABLE positions(n);'
                                'CREATE TABLE trades(n); CREATE TABLE ai_portfolio_actions(n);'
                                'INSERT INTO trades VALUES (17);')
        for i in range(8):
            release = self.root / ('demo-R{}-0123456-20260101'.format(i))
            (release / 'previous/dist').mkdir(parents=True)
            (release / 'previous/dist/index.js').touch()
            (release / 'stage').mkdir()
            os.utime(str(release), (100 + i, 100 + i))

    def test_restore_and_repeat(self):
        ops.run(self.root, self.db)
        self.assertEqual(len(list(self.root.iterdir())), 8)
        ops.run(self.root, self.db, True)
        daily, = self.root.glob('daily-demo-*')
        with gzip.open(str(daily / ops.ARCHIVE)) as f:
            restore = self.base / 'restore.db'
            restore.write_bytes(f.read())
        c = sqlite3.connect(str(restore))
        self.addCleanup(c.close)
        self.assertEqual(c.execute('SELECT n FROM trades').fetchall(), [(17,)])
        self.assertEqual(len(list(self.root.glob('demo-*'))), 6)
        ops.run(self.root, self.db, True)
        self.assertEqual(len(list(self.root.glob('daily-demo-*'))), 1)
        (daily / ops.ARCHIVE).write_bytes(b'bad')
        with self.assertRaises(RuntimeError):
            ops.run(self.root, self.db, True)

    def test_failure_preserves_history(self):
        with patch.object(ops.shutil, 'disk_usage') as usage:
            usage.return_value.free = 0
            with self.assertRaises(RuntimeError):
                ops.run(self.root, self.db, True)
        self.conn.execute('DROP TABLE positions')
        with self.assertRaises(RuntimeError):
            ops.run(self.root, self.db, True)
        self.assertEqual(len(list(self.root.iterdir())), 8)

    def test_exclusions_and_rotation(self):
        for name in ['live', 'anything-else']:
            (self.root / name).mkdir()
        (self.root / 'demo-other-0123456-20260102').symlink_to(self.base)
        releases = sorted(self.root.glob('demo-R*'))
        (releases[0] / '.keep').touch()
        (releases[1] / 'stage/new').touch()
        for i in range(5):
            daily = self.root / ('daily-demo-2026010{}'.format(i + 1))
            daily.mkdir()
            (daily / ops.ARCHIVE).touch()
            (daily / 'SHA256SUMS').touch()
            os.utime(str(daily), (100 + i, 100 + i))
        self.assertEqual([p.name for p in ops.candidates(self.root, time.time())],
                         ['daily-demo-20260102', 'daily-demo-20260101'])
        self.assertEqual(len(list(ops.candidates(self.root, time.time(), pending=True))), 3)

    def test_recent_and_unexpected_staging_are_safe(self):
        self.assertEqual(list(ops.candidates(self.root, 200)), [])
        stage = self.root / '.daily-demo.incomplete'
        stage.mkdir()
        (stage / '.keep').touch()
        with self.assertRaises(RuntimeError):
            ops.run(self.root, self.db, True)
        self.assertTrue((stage / '.keep').exists())


if __name__ == '__main__':
    unittest.main()
