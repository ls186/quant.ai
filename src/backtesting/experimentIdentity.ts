import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}
export function identityHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Hash actual sources including dirty edits, or the deployed bundle. Never invoke git/shell. */
export function backtestBuildIdentity(): string {
  const files: string[] = [];
  function collect(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(name);
      else if (/\.(ts|js|json)$/.test(name)) files.push(name);
    }
  }
  try {
    const sourceRuntime = import.meta.url.endsWith('.ts');
    collect(sourceRuntime ? 'src' : 'dist');
    files.push('package-lock.json');
    const hash = createHash('sha256');
    for (const file of files.sort()) hash.update(file.replaceAll('\\', '/')).update(readFileSync(file));
    return `sha256:${hash.digest('hex')}`;
  } catch { return 'unknown'; }
}
