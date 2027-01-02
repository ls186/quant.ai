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


def prune_deploy_backups(root, keep_releases=5, keep_pre=1, apply=True):
    """Prune expired .deploy/releases and .deploy/pre-* directories safely without touching active rollback chains."""
    root = safe_root(root)
    if keep_releases < 1 or keep_pre < 1:
        raise ValueError("keep_releases and keep_pre must be >= 1")
    deploy_dir = root / ".deploy"
    if not deploy_dir.is_dir() or deploy_dir.is_symlink():
        return {"status": "empty", "removed_releases": [], "removed_pre": [], "kept_releases": [], "kept_pre": []}

    protected_releases = set()
    active_file = deploy_dir / "current-release"
    cursor = active_file.read_text().strip() if active_file.is_file() else ""
    releases_dir = deploy_dir / "releases"
    while cursor and len(protected_releases) < keep_releases and cursor not in protected_releases:
        if not re.fullmatch(r"[0-9]{8}T[0-9]{6}-[a-f0-9]{8}", cursor):
            break
        protected_releases.add(cursor)
        meta_path = releases_dir / cursor / "release.json"
        if not meta_path.is_file() or meta_path.is_symlink():
            break
        try:
            cursor = str(json.loads(meta_path.read_text()).get("previous") or "").strip()
        except Exception:
            break

    all_releases = []
    if releases_dir.is_dir() and not releases_dir.is_symlink():
        for entry in sorted(releases_dir.iterdir(), key=lambda p: p.name, reverse=True):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if not re.fullmatch(r"[0-9]{8}T[0-9]{6}-[a-f0-9]{8}", entry.name):
                continue
            all_releases.append(entry)
            if len(protected_releases) < keep_releases:
                protected_releases.add(entry.name)

    pre_entries = [
        entry for entry in deploy_dir.iterdir()
        if not entry.is_symlink() and entry.is_dir() and entry.name.startswith("pre-")
    ]
    all_pre = sorted(pre_entries, key=lambda p: p.stat().st_mtime, reverse=True)
    protected_pre = {entry.name for entry in all_pre[:keep_pre]}

    removed_releases = []
    removed_pre = []
    freed_bytes = 0

    def dir_size(path):
        total = 0
        for p in path.rglob("*"):
            if p.is_file() and not p.is_symlink():
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
        return total

    for entry in all_releases:
        if entry.name in protected_releases:
            continue
        freed_bytes += dir_size(entry)
        removed_releases.append(entry.name)
        if apply:
            shutil.rmtree(str(entry))

    for entry in all_pre:
        if entry.name in protected_pre:
            continue
        freed_bytes += dir_size(entry)
        removed_pre.append(entry.name)
        if apply:
            shutil.rmtree(str(entry))

    return {
        "status": "pruned" if apply else "preview",
        "kept_releases": sorted(protected_releases),
        "kept_pre": sorted(protected_pre),
        "removed_releases": sorted(removed_releases),
        "removed_pre": sorted(removed_pre),
        "freed_bytes": freed_bytes,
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
    for name in plan["changed"] + plan["deleted"]:
        source = root / name
        if source.is_file():
            atomic_copy(source, backup / "files" / name)
    (backup / "release.json").write_text(json.dumps(plan, indent=2))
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
    prune_result = None
    try:
        prune_result = prune_deploy_backups(root, keep_releases=5, keep_pre=1, apply=True)
    except Exception as error:
        prune_result = {"status": "skipped", "error": str(error)}
    return {"status": "deployed", "release": ident, "prune": prune_result, **plan}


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
    parser.add_argument("--keep-releases", type=int, default=5)
    parser.add_argument("--keep-pre", type=int, default=1)
    args = parser.parse_args()
    root = safe_root(Path(args.root))
    work = Path(args.work)
    if args.action == "status":
        result = {"root": str(root), "healthy": health(args.port), "free_bytes": shutil.disk_usage(str(root)).free,
                  "releases": sorted(p.name for p in (root / ".deploy/releases").glob("*") if (p / "success").is_file())}
    elif args.action == "prune":
        if args.apply:
            with deployment_lock(root):
                result = prune_deploy_backups(root, keep_releases=args.keep_releases, keep_pre=args.keep_pre, apply=True)
        else:
            result = prune_deploy_backups(root, keep_releases=args.keep_releases, keep_pre=args.keep_pre, apply=False)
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
