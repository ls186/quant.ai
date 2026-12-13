import {lstatSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

// Only the explicitly bundled Windows addon belongs in a runtime bundle.
// Never traverse an arbitrary file: dependency, secrets directory or symlink.
export function bundledNativeFiles(root) {
  const config = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const spec = config.optionalDependencies?.['@libsql/win32-x64-msvc'];
  if (spec === undefined) return [];
  if (typeof spec !== 'string' || !/^file:vendor\/libsql-windows\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.tgz$/.test(spec)) {
    throw new Error('Invalid bundled native dependency path');
  }
  const file = spec.slice('file:'.length);
  for (const directory of ['vendor', 'vendor/libsql-windows']) {
    const info = lstatSync(join(root, directory));
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Native dependency directory must not be a symlink');
  }
  const info = lstatSync(join(root, file));
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('Native dependency must be a regular file');
  return [file];
}
