#!/usr/bin/env python3
"""ECS operations helper. Python standard library only; never imports trading code."""
import argparse
from contextlib import contextmanager
import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import ssl
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile

ARTIFACTS = ("dist", "public", "public-compressed")
NGINX = "/www/server/nginx/sbin/nginx"
VHOST = Path("/www/server/panel/vhost/nginx")
CERTS = Path("/www/server/panel/vhost/cert")
START_SCRIPT = "/www/server/nodejs/vhost/scripts/nof1.sh"
PID_FILE = "/www/server/nodejs/vhost/pids/nof1.pid"


def run(argv, **kwargs):
    result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
    if result.returncode:
        raise RuntimeError("{} failed: {}".format(argv[0], result.stderr.decode(errors="replace")[-2000:]))
    return result.stdout


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(data)
    return h.hexdigest()


def safe_root(root):
    root = Path(root)
    if not root.is_absolute() or root.is_symlink() or root.resolve() == Path(root.anchor):
        raise ValueError("unsafe application root")
    if not root.is_dir() or root.resolve() != root:
        raise ValueError("application root must be an existing canonical directory")
    for name in (".deploy",) + ARTIFACTS:
        if (root / name).is_symlink():
            raise ValueError("symlink in application root")
    return root


def artifact_path(root, name):
    parts = PurePosixPath(name).parts
    if (not isinstance(name, str) or "\\" in name or not parts or parts[0] not in ARTIFACTS
            or len(parts) < 2 or any(p in (".", "..") or p.startswith(".") for p in parts)
            or str(PurePosixPath(name)) != name
            or Path(name).suffix.lower() in (".key", ".pem", ".db", ".sqlite", ".zip")):
        raise ValueError("unsafe artifact path: " + str(name))
    target = root.joinpath(*parts)
    for p in (target,) + tuple(target.parents):
        if p == root:
            break
        if p.is_symlink():
            raise ValueError("symlink in artifact path")
    return target


def inventory(root):
    result = {}
    for prefix in ARTIFACTS:
        base = root / prefix
        if base.exists():
            for p in sorted(base.rglob("*")):
                name = p.relative_to(root).as_posix()
                artifact_path(root, name)
                if p.is_file():
                    result[name] = digest(p)
    return result


def release_plan(root, manifest):
    root = safe_root(root)
    for name, sha in manifest.items():
        artifact_path(root, name)
        if not re.fullmatch(r"[a-f0-9]{64}", sha):
            raise ValueError("invalid checksum")
    current = inventory(root)
    return {"changed": sorted(k for k in manifest if current.get(k) != manifest[k]),
            "deleted": sorted(k for k in current if k not in manifest)}


def check_dependencies(root, lock_hash):
    lock = Path(root) / "package-lock.json"
    if not lock.is_file() or linux_lock_hash(json.loads(lock.read_text())) != lock_hash:
        raise ValueError("dependencies differ: install matching package-lock.json in a maintenance window first")
    if not (Path(root) / "node_modules").is_dir():
        raise ValueError("dependencies missing: node_modules is required")


def linux_lock_hash(lock):
    """Ignore packages explicitly incompatible with this Linux x64 deployment."""
    lock = json.loads(json.dumps(lock))
    packages = lock.get("packages", {})
    excluded = set()
    for name, meta in list(packages.items()):
        compatible = True
        for key, expected in (("os", "linux"), ("cpu", "x64")):
            targets = meta.get(key, [])
            positive = [t for t in targets if not t.startswith("!")]
            if "!" + expected in targets or (positive and expected not in positive and "any" not in positive):
                compatible = False
        if not compatible:
            excluded.add(name)
            del packages[name]
    root = packages.get("", {})
    optional = root.get("optionalDependencies", {})
    for name in list(optional):
        if "node_modules/" + name in excluded:
            del optional[name]
    if not optional:
        root.pop("optionalDependencies", None)
    data = json.dumps(lock, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return hashlib.sha256(data).hexdigest()


def atomic_copy(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    previous = target.stat() if target.exists() else None
    temporary = target.with_name(target.name + ".deploy-tmp")
    if temporary.is_symlink():
        raise ValueError("unsafe temporary path")
    shutil.copy2(str(source), str(temporary))
    if previous is not None:
        os.chmod(str(temporary), previous.st_mode & 0o777)
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        owner = previous or target.parent.stat()
        os.chown(str(temporary), owner.st_uid, owner.st_gid)
    os.replace(str(temporary), str(target))


def release_id():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + os.urandom(4).hex()


def restore_files(root, backup):
    meta = json.loads((backup / "release.json").read_text())
    for name in meta["changed"] + meta["deleted"]:
        target = artifact_path(root, name)
        saved = backup / "files" / name
        if saved.is_file():
            atomic_copy(saved, target)
        elif target.is_file():
            target.unlink()


def _backup_payload(backup, meta):
    """Return file paths only for a managed release with an exact payload manifest."""
    saved = meta.get("saved")
    if meta.get("managed_release") != backup.name or not isinstance(saved, list):
        raise ValueError("invalid managed release marker")
    if any(not isinstance(name, str) for name in saved) or len(set(saved)) != len(saved):
        raise ValueError("invalid backup manifest")
    if not set(meta["deleted"]) <= set(saved) <= set(meta["changed"] + meta["deleted"]):
        raise ValueError("backup manifest does not match release")
    files = backup / "files"
    paths = {artifact_path(files, name) for name in saved}
    directories = {parent for path in paths for parent in path.parents if files in parent.parents or parent == files}
    # Reject unknown data and links before retiring any release, including the newest ones.
    expected = paths | directories | {backup / "success", backup / "release.json"}
    for path in backup.rglob("*"):
        if path.is_symlink() or path not in expected or path.resolve() != path:
            raise ValueError("unexpected file in managed release")
        if path in directories and not path.is_dir():
            raise ValueError("invalid backup directory")
    if any(not path.is_file() for path in paths):
        raise ValueError("backup file missing")
    return paths, directories


def prune_deploy_backups(root, keep_releases=5, apply=False):
    """Retire old rollback payloads on the verified active chain. Never scan by age."""
    root = safe_root(root)
    if type(keep_releases) is not int or not 1 <= keep_releases <= 100:
        raise ValueError("keep_releases must be between 1 and 100")
    deploy = root / ".deploy"
    releases = deploy / "releases"
    active = deploy / "current-release"
    if active.is_symlink() or releases.is_symlink() or releases.resolve() != releases:
        raise ValueError("unsafe deployment paths")
    cursor = active.read_text().strip() if active.is_file() else ""
    seen = set()
    kept, expired = [], []
    while cursor:
        if not re.fullmatch(r"[0-9]{8}T[0-9]{6}-[a-f0-9]{8}", cursor) or cursor in seen:
            raise ValueError("invalid release chain")
        seen.add(cursor)
        backup = releases / cursor
        record, success, retired = backup / "release.json", backup / "success", backup / "pruned"
        if (backup.is_symlink() or backup.resolve() != backup or not record.is_file()
                or any(p.is_symlink() for p in (record, success, retired))):
            raise ValueError("invalid release directory")
        meta = json.loads(record.read_text())
        if (not isinstance(meta, dict) or not isinstance(meta.get("previous"), str)
                or not all(isinstance(meta.get(key), list) for key in ("changed", "deleted"))):
            raise ValueError("invalid release metadata")
        names = meta["changed"] + meta["deleted"]
        if not names or any(not isinstance(name, str) for name in names) or len(set(names)) != len(names):
            raise ValueError("invalid release artifacts")
        for name in names:
            artifact_path(backup / "files", name)
        if retired.is_file() and not success.exists() and meta.get("managed_release") == cursor:
            break  # An earlier explicit prune already bounded this chain.
        if not success.is_file() or retired.exists():
            raise ValueError("release success marker missing")
        if "managed_release" in meta or "saved" in meta:
            paths, directories = _backup_payload(backup, meta)
            if len(seen) > keep_releases:
                expired.append((backup, paths, directories))
            else:
                kept.append(cursor)
        else:
            kept.append(cursor)  # Legacy releases have no explicit rotation permission.
        cursor = meta["previous"]

    freed = sum(path.stat().st_size for _, paths, _ in expired for path in paths)
    if apply:
        for backup, paths, directories in reversed(expired):
            # Withdraw rollback permission first. Keeping release.json preserves the
            # previous pointer even after rolling back every retained version.
            os.replace(str(backup / "success"), str(backup / "pruned"))
            for path in paths:
                path.unlink()
            for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
                directory.rmdir()
    return {
        "status": "pruned" if apply else "preview",
        "kept_releases": kept,
        "removed_releases": [backup.name for backup, _, _ in expired],
        "removed_pre": [],
        "freed_bytes": freed,
    }


def apply_release(root, manifest, stage, restart, healthy):
    root = safe_root(root)
    if not all(name in manifest for name in ("dist/index.js", "dist/forward-report.cjs", "public/index.html")):
        raise ValueError("release requires dist/index.js, dist/forward-report.cjs and public/index.html")
    plan = release_plan(root, manifest)
    if not plan["changed"] and not plan["deleted"]:
        return {"status": "unchanged"}
    for name in plan["changed"]:
        p = artifact_path(stage, name)
        if not p.is_file() or digest(p) != manifest[name]:
            raise ValueError("checksum mismatch: " + name)
    required = sum((root / n).stat().st_size for n in plan["changed"] + plan["deleted"] if (root / n).is_file())
    required += sum((stage / n).stat().st_size for n in plan["changed"])
    if shutil.disk_usage(str(root)).free < required + 128 * 1024 * 1024:
        raise ValueError("not enough disk space for backup and release")
    ident = release_id()
    backup = root / ".deploy" / "releases" / ident
    backup.mkdir(parents=True, mode=0o700)
    active = root / ".deploy" / "current-release"
    plan["previous"] = active.read_text().strip() if active.is_file() else ""
    saved = []
    for name in plan["changed"] + plan["deleted"]:
        source = root / name
        if source.is_file():
            atomic_copy(source, backup / "files" / name)
            saved.append(name)
    meta = {**plan, "managed_release": ident, "saved": saved}
    (backup / "release.json").write_text(json.dumps(meta, indent=2))
    try:
        for name in plan["changed"]:
            atomic_copy(stage / name, artifact_path(root, name))
        for name in plan["deleted"]:
            artifact_path(root, name).unlink()
        restart()
        if not healthy():
            raise RuntimeError("health check failed")
    except Exception as error:
        restore_files(root, backup)
        try:
            restart()
            recovered = healthy()
        except Exception:
            recovered = False
        raise RuntimeError("release failed; files rolled back; service recovered={}: {}".format(recovered, error))
    (backup / "success").touch()
    active.write_text(ident)
    return {"status": "deployed", "release": ident, **plan}


def rollback_release(root, ident, restart, healthy):
    root = safe_root(root)
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}-[a-f0-9]{8}", ident):
        raise ValueError("invalid release ID")
    backup = root / ".deploy" / "releases" / ident
    if backup.is_symlink() or not (backup / "success").is_file():
        raise ValueError("successful release backup not found")
    active = root / ".deploy" / "current-release"
    if not active.is_file() or active.read_text().strip() != ident:
        raise ValueError("only the current release can be rolled back; rollback in reverse order")
    restore_files(root, backup)
    restart()
    if not healthy():
        raise RuntimeError("rollback files restored but health check failed")
    active.write_text(json.loads((backup / "release.json").read_text()).get("previous", ""))
    return {"status": "rolled-back", "release": ident}


@contextmanager
def deployment_lock(root):
    import fcntl
    directory = root / ".deploy"
    directory.mkdir(mode=0o700, exist_ok=True)
    with (directory / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def health(port, attempts=1):
    for attempt in range(attempts):
        try:
            req = urllib.request.Request("http://127.0.0.1:{}/api/healthz".format(port))
            data = json.loads(urllib.request.urlopen(req, timeout=4).read())
            if data.get("ok") is True:
                return True
        except Exception:
            pass
        if attempt + 1 < attempts:
            time.sleep(2)
    return False


def restart_bt(root, pid_file=PID_FILE, proc_root=Path("/proc"), start=None, port_free=None):
    """Stop only the exact existing application; never starts a second trading process."""
    pid = int(Path(pid_file).read_text().strip())
    old = []
    for p in proc_root.iterdir():
        if not p.name.isdigit():
            continue
        try:
            if (p / "cwd").resolve() == root:
                args = (p / "cmdline").read_bytes().split(b"\0")
                if b"dist/index.js" in args or int(p.name) == pid:
                    old.append(int(p.name))
        except (OSError, ValueError):
            pass
    if (proc_root / str(pid)).exists() and pid not in old:
        raise ValueError("BT PID does not match application root; inspect manually")
    for proc in old:
        try:
            os.kill(proc, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for _ in range(30):
        active = []
        for proc in old:
            try:
                state = (proc_root / str(proc) / "stat").read_text().split(") ", 1)[1][0]
                if state != "Z":
                    active.append(proc)
            except FileNotFoundError:
                pass
        if not active:
            break
        time.sleep(1)
    else:
        raise RuntimeError("application did not stop gracefully; refusing SIGKILL or a duplicate start")
    if port_free is None:
        import socket
        with socket.socket() as sock:
            port_available = sock.connect_ex(("127.0.0.1", 3100)) != 0
    else:
        port_available = port_free()
    if not port_available:
        raise RuntimeError("port 3100 is still occupied; refusing duplicate start")
    if start is None:
        run(["runuser", "-u", "www", "--", "bash", START_SCRIPT], timeout=15)
    else:
        start()


def configure_proxy(root, port):
    env = root / ".env"
    blacklist = root / "ip-blacklist.txt"
    ident = release_id()
    backup = root / ".deploy" / ("proxy-" + ident)
    backup.mkdir(parents=True, mode=0o700)
    for source in (env, blacklist):
        if source.is_file():
            shutil.copy2(str(source), str(backup / source.name))
            os.chmod(str(backup / source.name), 0o600)
    text = env.read_text()
    settings = {"HOST": "127.0.0.1", "HTTP_HOST": "127.0.0.1", "TRUST_PROXY_HEADERS": "true"}
    for key, value in settings.items():
        text = re.sub(r"(?m)^\s*(?:export\s+)?" + key + r"\s*=.*\n?", "", text)
        text = text.rstrip() + "\n" + key + "=" + value + "\n"
    try:
        env.write_text(text)
        os.chmod(str(env), 0o600)
        if blacklist.is_file():
            blacklist.write_text("\n".join(line for line in blacklist.read_text().splitlines()
                                           if line.strip() not in ("127.0.0.1", "::1", "::ffff:127.0.0.1")) + "\n")
        restart_bt(root)
        if not health(port, 30):
            raise RuntimeError("proxy configuration health check failed")
    except Exception as error:
        for source in (env, blacklist):
            saved = backup / source.name
            if saved.is_file():
                atomic_copy(saved, source)
        try:
            restart_bt(root)
            recovered = health(port, 30)
        except Exception:
            recovered = False
        raise RuntimeError("proxy config failed; files restored at {}; service recovered={}: {}".format(backup, recovered, error))
    return {"status": "proxy-configured", "backup": str(backup)}


def nginx_config(domain, certdir, port):
    access_file = VHOST / (domain + ".access")
    access_include = "        include {};\n".format(access_file.as_posix()) if access_file.is_file() else ""
    return '''# Managed by scripts/deploy-ecs.mjs; edit the project helper, not this file.
map $http_upgrade $quant_connection_upgrade {{ default upgrade; '' ''; }}
server {{
    listen 80;
    server_name {domain};
    return 308 https://{domain}$request_uri;
}}
server {{
    listen 443 ssl;
    http2 on;
    server_name {domain};
    ssl_certificate {certdir}/fullchain.pem;
    ssl_certificate_key {certdir}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:quant_ssl:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;
    add_header X-Content-Type-Options nosniff always;
    access_log /www/wwwlogs/your-domain.example.com.log;
    error_log /www/wwwlogs/your-domain.example.com.error.log;
    location ~ (^|/)\\. {{ return 404; }}
    location / {{
{access_include}        proxy_pass http://127.0.0.1:{port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # The public listener replaces client-supplied forwarding headers.
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $quant_connection_upgrade;
        # Streaming responses (SSE/model output) must not wait in proxy buffers.
        proxy_buffering off;
        proxy_cache off;
        proxy_connect_timeout 5s;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }}
}}
'''.format(domain=domain, certdir=certdir, port=port, access_include=access_include)


def install_tls(root, archive, domain, port):
    if domain != "your-domain.example.com":
        raise ValueError("this server profile supports your-domain.example.com only")
    config = VHOST / (domain + ".conf")
    certdir = CERTS / domain / release_id()
    certdir.mkdir(parents=True, mode=0o700)
    os.chmod(str(certdir.parent), 0o700)
    with zipfile.ZipFile(str(archive)) as z:
        for name, target in ((domain + ".pem", "fullchain.pem"), (domain + ".key", "privkey.pem")):
            matches = [i for i in z.infolist() if i.filename == name and i.file_size < 1024 * 1024]
            if len(matches) != 1:
                raise ValueError("certificate archive must contain exactly one " + name)
            p = certdir / target
            p.write_bytes(z.read(matches[0]))
            os.chmod(str(p), 0o600)
    cert = str(certdir / "fullchain.pem")
    key = str(certdir / "privkey.pem")
    match = run(["openssl", "x509", "-in", cert, "-noout", "-checkhost", domain])
    if b"does NOT match" in match:
        raise ValueError("certificate hostname mismatch")
    run(["openssl", "x509", "-in", cert, "-noout", "-checkend", "604800"])
    start = run(["openssl", "x509", "-in", cert, "-noout", "-startdate"]).decode().strip().split("=", 1)[1]
    if ssl.cert_time_to_seconds(start) > time.time():
        raise ValueError("certificate is not valid yet")
    pubcert = run(["openssl", "x509", "-in", cert, "-pubkey", "-noout"])
    pubkey = run(["openssl", "pkey", "-in", key, "-pubout"], timeout=10)
    if pubcert.strip() != pubkey.strip():
        raise ValueError("certificate and private key do not match")
    meta = run(["openssl", "x509", "-in", cert, "-noout", "-subject", "-issuer", "-dates"]).decode()
    saved = config.read_bytes() if config.exists() else None
    legacy = VHOST / "YOUR_SERVER_IP_3000.conf"
    legacy_saved = legacy.read_bytes() if legacy.is_file() else None
    legacy_changed = legacy_saved is not None and b"proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;" in legacy_saved
    if legacy_changed:
        (root / ".deploy" / ("nginx-legacy-" + release_id() + ".conf")).write_bytes(legacy_saved)
        legacy.write_bytes(legacy_saved.replace(b"proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
                                                b"proxy_set_header X-Forwarded-For $remote_addr;"))
    if saved is not None:
        backup = root / ".deploy" / ("nginx-" + release_id() + ".conf")
        backup.write_bytes(saved)
    temporary = config.with_suffix(".conf.pending")
    temporary.write_text(nginx_config(domain, certdir, port))
    os.chmod(str(temporary), 0o600)
    os.replace(str(temporary), str(config))
    try:
        run([NGINX, "-t"])
        run([NGINX, "-s", "reload"])
    except Exception:
        if legacy_changed:
            legacy.write_bytes(legacy_saved)
        if saved is None:
            config.unlink()
        else:
            config.write_bytes(saved)
        run([NGINX, "-t"])
        raise
    # Security group is external. Ensure the host firewall also permits both ports.
    for portname in ("80/tcp", "443/tcp"):
        run(["firewall-cmd", "--add-port=" + portname])
        run(["firewall-cmd", "--permanent", "--add-port=" + portname])
    return {"status": "tls-installed", "certificate": meta, "config": str(config)}


def cleanup_logs(apply=False):
    access = Path("/www/wwwlogs/YOUR_SERVER_IP_3000.log")
    requests = Path("/www/wwwlogs/request")
    cutoff = time.time() - 30 * 86400
    obsolete = [p for p in requests.glob("*.json") if p.is_file() and not p.is_symlink() and p.stat().st_mtime < cutoff]
    result = {"status": "preview", "nginx_access_bytes": access.stat().st_size if access.is_file() else 0,
              "old_request_files": len(obsolete), "old_request_bytes": sum(p.stat().st_size for p in obsolete),
              "preserved": [".voltagent", "logs/execution-cost-evidence.jsonl", "logs/runtime-monitoring.jsonl*"]}
    if not apply:
        return result
    before = shutil.disk_usage("/").free
    if access.is_file() and not access.is_symlink() and access.stat().st_size > 20 * 1024 * 1024:
        rotated = access.with_name(access.name + "." + release_id())
        access.rename(rotated)
        run([NGINX, "-s", "reopen"])
        time.sleep(2)
        with rotated.open("rb") as source, gzip.open(str(rotated) + ".gz", "wb", compresslevel=1) as target:
            shutil.copyfileobj(source, target)
        rotated.unlink()
    for p in obsolete:
        p.unlink()
    run(["journalctl", "--rotate"])
    run(["journalctl", "--vacuum-size=64M"])
    rule = '''/www/wwwlogs/YOUR_SERVER_IP_3000.log /www/wwwlogs/YOUR_SERVER_IP_3000.error.log /www/wwwlogs/your-domain.example.com.log /www/wwwlogs/your-domain.example.com.error.log {
    daily
    maxsize 20M
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    dateext
    create 0640 www www
    sharedscripts
    postrotate
        /www/server/nginx/sbin/nginx -s reopen
    endscript
}
/www/wwwlogs/nodejs/nof1.log {
    daily
    maxsize 20M
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
'''
    rotation = Path("/etc/logrotate.d/quant-ecs")
    rotation.write_text(rule)
    os.chmod(str(rotation), 0o644)
    run(["logrotate", "-d", str(rotation)])
    result.update(status="cleaned", freed_bytes=shutil.disk_usage("/").free - before)
    return result


def extract_payload(archive, stage, manifest):
    with tarfile.open(str(archive), "r:gz") as tar:
        seen = set()
        for member in tar.getmembers():
            if member.name not in manifest or not member.isfile() or member.name in seen:
                raise ValueError("unsafe archive member: " + member.name)
            seen.add(member.name)
            target = artifact_path(stage, member.name)
            target.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["plan", "deploy", "rollback", "https", "proxy", "logs", "status", "prune"])
    parser.add_argument("--root", default="/www/wwwroot/nof1")
    parser.add_argument("--domain", default="your-domain.example.com")
    parser.add_argument("--port", type=int, default=3100)
    parser.add_argument("--work", required=True)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--restart", action="store_true")
    parser.add_argument("--release")
    parser.add_argument("--keep-releases", type=int)
    args = parser.parse_args()
    if args.keep_releases is not None and args.action != "prune":
        parser.error("--keep-releases is only valid for prune")
    root = safe_root(Path(args.root))
    work = Path(args.work)
    if args.action == "status":
        result = {"root": str(root), "healthy": health(args.port), "free_bytes": shutil.disk_usage(str(root)).free,
                  "releases": sorted(p.name for p in (root / ".deploy/releases").glob("*") if (p / "success").is_file())}
    elif args.action == "prune":
        keep = args.keep_releases if args.keep_releases is not None else 5
        if args.apply:
            with deployment_lock(root):
                result = prune_deploy_backups(root, keep_releases=keep, apply=True)
        else:
            result = prune_deploy_backups(root, keep_releases=keep)
    elif args.action == "logs":
        result = cleanup_logs(args.apply)
    elif args.action in ("https", "proxy"):
        if not args.apply:
            result = {"status": "preview", "action": args.action, "domain": args.domain, "restart_required": args.action == "proxy"}
        else:
            with deployment_lock(root):
                result = install_tls(root, work / "certificate.zip", args.domain, args.port) if args.action == "https" else configure_proxy(root, args.port)
    else:
        if args.action == "rollback":
            if not args.apply or not args.restart:
                raise ValueError("rollback requires --apply --restart")
            with deployment_lock(root):
                result = rollback_release(root, args.release or "", lambda: restart_bt(root), lambda: health(args.port, 30))
        else:
            data = json.loads((work / "manifest.json").read_text())
            check_dependencies(root, data["lockHash"])
            plan = release_plan(root, data["files"])
            if args.action == "plan" or not args.apply:
                result = {"status": "preview", **plan}
            elif not args.restart:
                raise ValueError("deployment requires --restart; partial replacement of a running app is unsafe")
            else:
                stage = work / "stage"
                stage.mkdir()
                extract_payload(work / "payload.tgz", stage, data["files"])
                with deployment_lock(root):
                    result = apply_release(root, data["files"], stage, lambda: restart_bt(root), lambda: health(args.port, 30))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR: " + str(error), file=sys.stderr)
        sys.exit(1)
