"""Linux / Python 3.6+. Only --apply writes. Never rotate before verification."""
import argparse
import datetime
import fcntl
import gzip
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

ROOT = Path('/root/quant-backups')
DB = Path('/opt/quant-binance-demo/.voltagent/binance-demo.db')
DAY = 86400
DAILY = re.compile(r'daily-demo-[0-9]{8}')
RELEASE = re.compile(r'demo-[A-Za-z0-9_-]+-[0-9a-f]{7,40}-[0-9]{8}')
ARCHIVE = 'binance-demo.db.gz'


def checked_dir(path):
    return path.is_dir() and not path.is_symlink() and path.resolve() == path


def protected(path):
    return os.path.lexists(str(path / '.keep'))


def candidates(root, now, pending=False):
    daily, releases = [], []
    for item in root.iterdir():
        if not checked_dir(item) or protected(item):
            continue
        if DAILY.fullmatch(item.name):
            if ({p.name for p in item.iterdir()} == {ARCHIVE, 'SHA256SUMS'}
                    and all(p.is_file() and not p.is_symlink() for p in item.iterdir())):
                daily.append(item)
        elif RELEASE.fullmatch(item.name):
            stage = item / 'stage'
            bundle = item / 'previous/dist/index.js'
            if (checked_dir(stage) and not any(stage.iterdir()) and
                    bundle.is_file() and bundle.resolve() == bundle):
                releases.append(item)
    daily.sort(key=lambda p: p.name, reverse=True)
    releases.sort(key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True)
    for group, keep in ((daily, 2 if pending else 3), (releases, 6)):
        for path in group[keep:]:
            if now - path.stat().st_mtime >= DAY:
                yield path


def sync_dir(path):
    fd = os.open(str(path), os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def checksum(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        h.update(block)
    return h.hexdigest()


def verify(folder):
    archive = folder / ARCHIVE
    manifest = folder / 'SHA256SUMS'
    if not checked_dir(folder) or any(p.is_symlink() or not p.is_file()
                                      for p in (archive, manifest)):
        raise RuntimeError('unexpected snapshot layout')
    with archive.open('rb') as src:
        if manifest.read_text() != '{}  {}\n'.format(checksum(src), ARCHIVE):
            raise RuntimeError('snapshot hash mismatch')


def snapshot(db, work):
    raw = work / 'snapshot.db'
    # The target is relative to our private staging directory. Never copy a live WAL file.
    cli = ['/usr/bin/sqlite3', '-batch', '-bail', '-readonly']
    subprocess.run(cli + [str(db), '.timeout 3000', '.backup snapshot.db'],
                   cwd=str(work), check=True, timeout=240)
    query = ("PRAGMA quick_check; SELECT count(*) FROM sqlite_master WHERE type='table' "
             "AND name IN ('positions','trades','ai_portfolio_actions');")
    if subprocess.check_output(cli + [str(raw), query], timeout=240) != b'ok\n3\n':
        raise RuntimeError('invalid demo database snapshot')
    archive = work / ARCHIVE
    with raw.open('rb') as src, archive.open('xb') as dest:
        with gzip.GzipFile(fileobj=dest, mode='wb', compresslevel=3) as compressed:
            shutil.copyfileobj(src, compressed, 1024 * 1024)
        dest.flush()
        os.fsync(dest.fileno())
    with gzip.open(str(archive), 'rb') as restored, raw.open('rb') as src:
        if checksum(src) != checksum(restored):
            raise RuntimeError('compressed database verification failed')
    with archive.open('rb') as src, (work / 'SHA256SUMS').open('x') as manifest:
        manifest.write('{}  {}\n'.format(checksum(src), ARCHIVE))
        manifest.flush()
        os.fsync(manifest.fileno())
    for p in work.glob('snapshot.db*'):
        p.unlink()
    sync_dir(work)


def run(root, db, apply=False):
    if not checked_dir(root) or not db.is_file() or db.resolve() != db:
        raise RuntimeError('unexpected demo path')
    fd = os.open(str(root), os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        today = root / datetime.date.today().strftime('daily-demo-%Y%m%d')
        work = root / '.daily-demo.incomplete'
        if apply and os.path.lexists(str(work)):
            allowed = {ARCHIVE, 'SHA256SUMS', 'snapshot.db', 'snapshot.db-journal',
                       'snapshot.db-shm', 'snapshot.db-wal'}
            if not checked_dir(work) or any(p.name not in allowed or p.is_symlink()
                                            or not p.is_file() for p in work.iterdir()):
                raise RuntimeError('unexpected staging path')
            shutil.rmtree(str(work))
        if os.path.lexists(str(today)):
            verify(today)
        else:
            print('snapshot', today.name, 'apply' if apply else 'preview')
            wal = Path(str(db) + '-wal')
            size = db.stat().st_size + (wal.stat().st_size if wal.exists() else 0)
            if shutil.disk_usage(str(root)).free < 2 * size + 1024**3:
                raise RuntimeError('insufficient space for snapshot and 1 GiB reserve')
            if apply:
                work.mkdir(mode=0o700)
                try:
                    snapshot(db, work)
                    verify(work)
                    work.rename(today)
                    sync_dir(root)
                finally:
                    if work.exists():
                        shutil.rmtree(str(work))
        for path in candidates(root, time.time(), pending=not today.exists()):
            if path == today or protected(path):
                continue
            print('rotate' if apply else 'would rotate', path.name)
            if apply:
                shutil.rmtree(str(path))
        print('freeMiB', shutil.disk_usage(str(root)).free // 1024**2)
    finally:
        os.close(fd)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    run(ROOT, DB, args.apply)
