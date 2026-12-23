import { build } from 'esbuild';
await build({
  entryPoints: ['src/scanner/utils/reportWorker.ts'],
  platform: 'node', target: 'node20', format: 'cjs', bundle: true,
  external: ['@libsql/client'], outfile: 'dist/forward-report.cjs',
});
