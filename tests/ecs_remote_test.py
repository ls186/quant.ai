"""Offline release / rollback tests. Only operate inside a fresh temporary root."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "ops"))
import ecs_remote as ops


class BackupRetentionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.stage = self.root / "stage"
        self.deploy = self.root / ".deploy"
        self.active = self.deploy / "current-release"
        self.releases = self.deploy / "releases"
        self.releases.mkdir(parents=True)
        for folder in ("pre-manual-db-export", "pre-20261224T000000-abcdef01", "pre-latest"):
            path = self.deploy / folder
            path.mkdir()
            (path / "manual").write_text("preserve")
        for root in (self.stage, self.root):
            (root / "dist").mkdir(parents=True)
            (root / "public").mkdir()
            (root / "dist/index.js").write_text("stable")
            (root / "dist/forward-report.cjs").write_text("stable")
            (root / "public/index.html").write_text("0")
        self.ids = []
        for i in range(1, 8):
            (self.stage / "public/index.html").write_text(str(i))
            result = ops.apply_release(self.root, ops.inventory(self.stage), self.stage, lambda: None, lambda: True)
            self.assertEqual(result["changed"], ["public/index.html"])
            self.assertEqual(result["deleted"], [])
            self.ids.append(result["release"])

    def inventory(self):
        return {p.relative_to(self.deploy): p.read_bytes() for p in self.deploy.rglob("*") if p.is_file()}

    def test_deploy_never_prunes(self):
        for ident in self.ids:
            self.assertTrue((self.releases / ident / "files/public/index.html").is_file())
        self.assertEqual(len(list(self.deploy.glob("pre-*/manual"))), 3)

    def test_explicit_retention_and_rollback_boundary(self):
        # Success-like directories outside the active chain are never owned by this run.
        unrelated = self.releases / "20261220T000000-1234abcd"
        unrelated.mkdir()
        (unrelated / "success").touch()
        (unrelated / "release.json").write_text("{}")
        before = self.inventory()
        preview = ops.prune_deploy_backups(self.root, keep_releases=3)
        self.assertEqual(before, self.inventory())
        self.assertEqual(preview["status"], "preview")
        self.assertEqual(sorted(preview["removed_releases"]), sorted(self.ids[:-3]))
        self.assertEqual(preview["removed_pre"], [])
        self.assertEqual(preview["freed_bytes"], 4)
        applied = ops.prune_deploy_backups(self.root, keep_releases=3, apply=True)
        self.assertEqual(preview["removed_releases"], applied["removed_releases"])
        self.assertEqual(len(list(self.deploy.glob("pre-*/manual"))), 3)
        self.assertTrue((unrelated / "success").exists())
        for ident in self.ids[:-3]:
            self.assertTrue((self.releases / ident / "release.json").is_file())
            self.assertFalse((self.releases / ident / "files/public/index.html").exists())
        self.assertEqual(ops.prune_deploy_backups(self.root, keep_releases=3, apply=True)["removed_releases"], [])
        for i in range(6, 3, -1):
            ops.rollback_release(self.root, self.ids[i], lambda: None, lambda: True)
            self.assertEqual(self.active.read_text(), self.ids[i-1])
            self.assertTrue((self.releases / self.ids[i-1]).is_dir())
            self.assertEqual((self.root / "public/index.html").read_text(), str(i))
        with self.assertRaises(ValueError):
            ops.rollback_release(self.root, self.ids[3], lambda: None, lambda: True)
        self.assertEqual((self.root / "public/index.html").read_text(), "4")

    def test_invalid_chain_never_partially_prunes(self):
        oldest = self.releases / self.ids[0]
        meta = oldest / "release.json"
        saved = meta.read_text()
        for invalid in ("{", "{}", "[]", *[
                json.dumps(dict(json.loads(saved), previous=ident))
                for ident in (self.ids[2], "20261220T000000-00000099", "../outside", None)]):
            meta.write_text(invalid)
            before = self.inventory()
            with self.assertRaises(ValueError):
                ops.prune_deploy_backups(self.root, keep_releases=2, apply=True)
            self.assertEqual(self.inventory(), before)
        meta.write_text(saved)
        extra = oldest / "files/private.data"
        extra.write_text("manual")
        with self.assertRaises(ValueError):
            ops.prune_deploy_backups(self.root, keep_releases=2, apply=True)
        self.assertTrue(extra.exists())
        extra.unlink()
        (oldest / "success").unlink()
        with self.assertRaises(ValueError):
            ops.prune_deploy_backups(self.root, keep_releases=2, apply=True)
        self.assertEqual(len(list(self.releases.glob("*/files/public/index.html"))), 7)

    def test_legacy_backup_stays_manual(self):
        path = self.releases / self.ids[0] / "release.json"
        original = json.loads(path.read_text())
        path.write_text(json.dumps({key: original[key] for key in ("previous", "changed", "deleted")}))
        plan = ops.prune_deploy_backups(self.root, keep_releases=2, apply=True)
        self.assertNotIn(self.ids[0], plan["removed_releases"])
        self.assertTrue((path.parent / "files/public/index.html").exists())

    def test_symlink_is_not_a_backup(self):
        oldest = self.releases / self.ids[0]
        try:
            (oldest / "files/alias").symlink_to(self.root / "public", target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("local symlinks unavailable")
        with self.assertRaises(ValueError):
            ops.prune_deploy_backups(self.root, keep_releases=1, apply=True)
        self.assertEqual((self.root / "public/index.html").read_text(), "7")
        self.assertEqual(len(list(self.releases.glob("*/files/public/index.html"))), 7)


if __name__ == "__main__":
    unittest.main()
