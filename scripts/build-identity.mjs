import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join, relative, extname, basename } from 'node:path';
import { bundledNativeFiles } from './bundled-native-files.mjs';

// Explicit source allowlist: no environment files, trading databases or logs.
export function createBuildIdentity(root, builtAt = new Date().toISOString()) {
  const paths = [];
  function visit(path) {
    if (basename(path).startsWith('.') || basename(path) === '__pycache__') return;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('Build identity does not follow symbolic links');
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else if (stat.isFile()) {
      const name = relative(root, path).replaceAll('\\', '/');
      const extensions = name.startsWith('public/')
        ? ['.js', '.json', '.html', '.css', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico', '.woff', '.woff2', '.ttf']
        : ['.ts', '.js', '.mjs', '.cjs', '.json'];
      if (extensions.includes(extname(path))) paths.push(path);
    }
  }
  for (const name of ['src', 'public', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsdown.config.ts']) {
    visit(join(root, name));
  }
  for (const name of bundledNativeFiles(root)) paths.push(join(root, name));
  const hash = createHash('sha256');
  for (const path of paths.sort()) {
    const name = relative(root, path).replaceAll('\\', '/');
    const contentHash = createHash('sha256').update(readFileSync(path)).digest('hex');
    hash.update(JSON.stringify([name, contentHash]) + '\n');
  }
  let commit = null;
  try {
    const value = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']}).trim();
    if (/^[a-f0-9]{40,64}$/.test(value)) commit = value;
  } catch { /* Source archives may have no Git metadata. Content identity is still available. */ }
  return {version: 1, commit, sourceHash: hash.digest('hex'), sourceFiles: paths.length, builtAt};
}
