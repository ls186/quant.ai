#!/usr/bin/env node
// Existing Alibaba Cloud / BaoTa profile. Uses OpenSSH + remote Python; no npm dependencies.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaults = {
  host: 'YOUR_SERVER_IP', user: 'root', port: '22',
  key: join(homedir(), '.ssh', 'id_ed25519'),
  remoteRoot: '/www/wwwroot/nof1', domain: 'your-domain.example.com', appPort: '3100',
  cert: 'your-ssl-cert-bundle.zip',
};
const help = `Usage: node scripts/deploy-ecs.mjs <action> [options]
Actions:
  status                    Read-only health, disk and rollback list
  logs [--apply]            Preview / clean old operational logs
  prune [--apply]           Preview / retire old managed rollback files on the current chain
  https [--apply]           Validate and install certificate, reload Nginx
  proxy --apply             Configure trusted proxy + loopback; restart existing BT app
  plan [--skip-build]       Build locally and compare actual remote SHA-256
  deploy --apply --restart  Upload changed artifacts, back up, restart, verify health
  rollback --release ID --apply --restart
Options:
  --host IP --user USER --port PORT --key PATH --remote-root PATH
  --cert ZIP --domain your-domain.example.com --app-port 3100
  --skip-build              Use already verified dist/public build
  --full                    Upload all artifacts instead of only changed files
  --keep-releases N         Prune only, retain the latest N rollback versions (1-100, default 5)
No .env, database, node_modules, logs, certificates or source files are uploaded.
Dependency lock must already match server; see docs/ECS_DEPLOYMENT_ZH.md.
`;

export function parseArgs(argv) {
  if (argv.includes('--help') || argv.length === 0) return { help: true };
  const result = { ...defaults, action: argv[0] };
  if (!['status', 'logs', 'prune', 'https', 'proxy', 'plan', 'deploy', 'rollback'].includes(result.action)) throw new Error('Unknown action');
  const flags = new Set(['apply', 'restart', 'skip-build', 'full']);
  const values = new Set(['host', 'user', 'port', 'key', 'remote-root', 'domain', 'app-port', 'cert', 'release', 'keep-releases']);
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index].replace(/^--/, '');
    if (!argv[index].startsWith('--') || (!flags.has(key) && !values.has(key))) throw new Error('Unknown argument: ' + argv[index]);
    const prop = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) result[prop] = true;
    else {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value: ' + key);
      result[prop] = value;
    }
  }
  if (!/^[a-zA-Z0-9.-]+$/.test(result.host) || !/^[a-z_][a-z0-9_-]*$/i.test(result.user)) throw new Error('Invalid SSH target');
  for (const value of [result.port, result.appPort]) if (!/^\d+$/.test(value) || +value < 1 || +value > 65535) throw new Error('Invalid port');
  if (result.keepReleases !== undefined) {
    if (result.action !== 'prune') throw new Error('--keep-releases is only valid for prune');
    if (!/^\d+$/.test(result.keepReleases) || +result.keepReleases < 1 || +result.keepReleases > 100)
      throw new Error('Invalid retention count');
  }
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(result.remoteRoot)) throw new Error('Invalid remote root');
  if (['/', '/www', '/www/wwwroot', '/root', '/etc', '/usr'].includes(result.remoteRoot)) throw new Error('Unsafe remote root');
  if (result.action === 'proxy' && result.remoteRoot !== defaults.remoteRoot) throw new Error('proxy requires the existing nof1 BT profile');
  return result;
}

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, { encoding: 'utf8', shell: false, maxBuffer: 32 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message || result.stderr || `exit ${result.status}`}`);
  return result.stdout?.trim() ?? '';
}

export function collectManifest(root) {
  const files = {};
  function walk(relative) {
    const absolute = join(root, ...relative.split('/'));
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error('Symlink not allowed: ' + relative);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        if (name.startsWith('.') || (relative === 'dist' && name === 'deploy')) throw new Error('Unexpected build artifact: ' + relative + '/' + name);
        walk(relative + '/' + name);
      }
    } else if (stat.isFile()) {
      if (/\.(key|pem|db|sqlite|zip|tgz)$/i.test(relative) || relative.includes('\\')) throw new Error('Unsafe artifact: ' + relative);
      files[relative] = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    }
  }
  for (const name of ['dist', 'public', 'public-compressed']) if (existsSync(join(root, name))) walk(name);
  for (const file of ['dist/index.js', 'dist/forward-report.cjs', 'dist/board-curated.cjs', 'dist/board-storage.cjs', 'dist/paper-replay.cjs', 'public/index.html']) {
    if (!files[file]) throw new Error(`Missing ${file}. Run npm run build first.`);
  }
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (JSON.stringify(canonical(pkg[key] ?? {})) !== JSON.stringify(canonical(lock.packages?.['']?.[key] ?? {}))) {
      throw new Error('package.json and package-lock.json differ: ' + key);
    }
  }
  return { version: 1, lockHash: linuxLockHash(lock), files };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function linuxLockHash(value) {
  const lock = structuredClone(value);
  const packages = lock.packages ?? {};
  const excluded = new Set();
  for (const [name, meta] of Object.entries(packages)) {
    const compatible = [['os', 'linux'], ['cpu', 'x64']].every(([key, expected]) => {
      const targets = meta[key] ?? [], positive = targets.filter(t => !t.startsWith('!'));
      return !targets.includes('!' + expected) && (!positive.length || positive.includes(expected) || positive.includes('any'));
    });
    if (!compatible) { excluded.add(name); delete packages[name]; }
  }
  const root = packages[''] ?? {};
  for (const name of Object.keys(root.optionalDependencies ?? {})) if (excluded.has('node_modules/' + name)) delete root.optionalDependencies[name];
  if (!Object.keys(root.optionalDependencies ?? {}).length) delete root.optionalDependencies;
  return createHash('sha256').update(JSON.stringify(canonical(lock))).digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(help); return; }
  if (args.apply && args.action === 'deploy' && !args.restart) throw new Error('deploy --apply requires --restart');
  if (args.restart && args.remoteRoot !== defaults.remoteRoot) throw new Error('Restart is restricted to the existing BT nof1 profile');
  const connection = ['-i', resolve(args.key), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
  const target = args.user + '@' + args.host;
  const ssh = command => run('ssh', [...connection, '-p', args.port, target, command]);
  const upload = (local, remote) => run('scp', [...connection, '-P', args.port, local, target + ':' + remote]);
  const temporary = mkdtempSync(join(tmpdir(), 'quant-ecs-'));
  let remote;
  try {
    remote = ssh('umask 077; mktemp -d /tmp/quant-ops.XXXXXXXX');
    if (!/^\/tmp\/quant-ops\.[a-zA-Z0-9]+$/.test(remote)) throw new Error('Unexpected remote work directory');
    upload(join(project, 'scripts', 'ops', 'ecs_remote.py'), remote + '/ecs_remote.py');
    const remoteArgs = ['--root', args.remoteRoot, '--work', remote, '--domain', args.domain, '--port', args.appPort];
    function invoke(action, extra = []) {
      const command = ['python3', remote + '/ecs_remote.py', action, ...remoteArgs, ...extra];
      return JSON.parse(ssh(command.map(shellQuote).join(' ')));
    }
    if (['plan', 'deploy'].includes(args.action)) {
      if (!args.skipBuild) {
        console.log('Building locally...');
        const build = process.platform === 'win32'
          ? spawnSync('cmd.exe', ['/d', '/c', 'npm run build'], { cwd: project, stdio: 'inherit' })
          : spawnSync('npm', ['run', 'build'], { cwd: project, stdio: 'inherit' });
        if (build.status !== 0) throw new Error('Build failed; nothing deployed');
      }
      const manifest = collectManifest(project);
      const manifestFile = join(temporary, 'manifest.json');
      writeFileSync(manifestFile, JSON.stringify(manifest));
      upload(manifestFile, remote + '/manifest.json');
      const plan = invoke('plan');
      console.log(JSON.stringify(plan, null, 2));
      if (args.action === 'plan' || !args.apply) return;
      if (!plan.changed.length && !plan.deleted.length) { console.log('Unchanged; no upload or restart.'); return; }
      const changed = args.full ? Object.keys(manifest.files) : plan.changed;
      const payload = join(temporary, 'payload.tgz');
      // An empty tar is valid for a deletion-only release.
      const list = join(temporary, 'files.txt');
      if (changed.some(name => /[\r\n]/.test(name))) throw new Error('Invalid artifact filename');
      writeFileSync(list, changed.join('\n') + (changed.length ? '\n' : ''));
      run('tar', ['-czf', payload, '-C', project, '-T', list]);
      upload(payload, remote + '/payload.tgz');
      console.log(JSON.stringify(invoke('deploy', ['--apply', '--restart']), null, 2));
    } else {
      if (args.action === 'https' && args.apply) upload(resolve(project, args.cert), remote + '/certificate.zip');
      const extra = [];
      if (args.apply) extra.push('--apply');
      if (args.restart) extra.push('--restart');
      if (args.release) extra.push('--release', args.release);
      if (args.keepReleases) extra.push('--keep-releases', args.keepReleases);
      console.log(JSON.stringify(invoke(args.action, extra), null, 2));
    }
  } finally {
    if (remote && /^\/tmp\/quant-ops\.[a-zA-Z0-9]+$/.test(remote)) {
      try { ssh('rm -rf -- ' + shellQuote(remote)); } catch (error) { console.error('Remote cleanup failed: ' + error.message); }
    }
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
