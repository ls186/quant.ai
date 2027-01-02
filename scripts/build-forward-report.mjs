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
const replay = await build({
  entryPoints: ['src/quant/paperReplayWorker.ts'],
  platform: 'node', target: 'node20', format: 'cjs', bundle: true,
  outfile: 'dist/paper-replay.cjs', metafile: true,
});
const pure = new Set([
  'quant/paperReplayWorker','quant/paperExitSequence','quant/exitObservationReplay',
  'quant/readQuantExitPolicy','quant/exitEventState','quant/exitFillSimulation',
  'quant/dynamicReduceEvent','quant/dynamicReduceMath','quant/exitRuleMath',
  'services/markPriceObservation','utils/closeSizePlan','utils/orderUtils',
].map(file => 'src/' + file + '.ts'));
for (const [file, input] of Object.entries(replay.metafile.inputs)) {
  if (!pure.has(file)) throw new Error('Unexpected paper replay dependency: ' + file);
  for (const dep of input.imports) {
    if (dep.kind !== 'import-statement' || (dep.external && !['node:crypto','node:worker_threads'].includes(dep.path)))
      throw new Error('Unexpected paper replay import: ' + dep.path);
  }
}
