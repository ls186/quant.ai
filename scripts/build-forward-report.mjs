import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
await build({
  entryPoints: ['src/scanner/utils/reportWorker.ts'],
  platform: 'node', target: 'node20', format: 'cjs', bundle: true,
  external: ['@libsql/client'], outfile: 'dist/forward-report.cjs',
});
await build({
  entryPoints: ['src/services/marketBoards/curatedWorker.ts'],
  platform: 'node', target: 'node20', format: 'cjs', bundle: true,
  outfile: 'dist/board-curated.cjs',
});
await copyFile('src/services/marketBoards/board-storage.cjs', 'dist/board-storage.cjs');
