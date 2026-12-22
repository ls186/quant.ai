"""Lossless compression for cold demo deployment snapshots. Dry-run unless --apply."""
import argparse
import gzip
import hashlib
import os
import shutil
import tempfile
import time
from pathlib import Path


def digest(stream):
    result = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        result.update(block)
    return result.digest()


def compact(path, apply=False):
    if path.is_symlink() or not path.is_file():
        return 0
    before = path.stat()
    target = path.with_suffix('.db.gz')
    wal = path.with_name(path.name + '-wal')
    if target.exists() or before.st_nlink != 1 or (wal.exists() and wal.stat().st_size):
        return 0
    if time.time() - before.st_mtime < 6 * 3600:
        return 0
    if not apply:
        return before.st_size
    if shutil.disk_usage(str(path.parent)).free < before.st_size + 512 * 1024**2:
        raise RuntimeError("insufficient temporary space")
    with tempfile.TemporaryDirectory(dir=str(path.parent)) as tmp:
        archive = Path(tmp) / 'before.db.gz'
        with path.open('rb') as src, archive.open('xb') as dst:
            os.fchmod(dst.fileno(), 0o600)
            with gzip.GzipFile(fileobj=dst, mode='wb', compresslevel=5) as out:
                shutil.copyfileobj(src, out, 1024 * 1024)
            dst.flush()
            os.fsync(dst.fileno())
        with path.open('rb') as src, gzip.open(str(archive), 'rb') as check:
            if digest(src) != digest(check):
                raise RuntimeError('compression verification failed')
        after = path.stat()
        if (before.st_ino, before.st_mtime_ns, before.st_size) != (after.st_ino, after.st_mtime_ns, after.st_size) or (wal.exists() and wal.stat().st_size):
            raise RuntimeError('snapshot changed')
        if archive.stat().st_size >= before.st_size:
            return 0
        os.link(str(archive), str(target))
        fd = os.open(str(path.parent), os.O_DIRECTORY)
        try:
            os.fsync(fd)
            path.unlink()
            os.fsync(fd)
        finally:
            os.close(fd)
        return before.st_size - target.stat().st_size


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    root = Path('/root/quant-backups')
    if root.resolve() != root:
        raise RuntimeError('unexpected backup directory')
    snapshots = sorted((p for p in root.glob('*/before.db') if not p.parent.is_symlink() and p.is_file()),
                       key=lambda p: p.stat().st_mtime, reverse=True)
    for snapshot in snapshots[2:]:
        print(snapshot.parent.name, 'saved' if args.apply else 'eligible', compact(snapshot, args.apply))
