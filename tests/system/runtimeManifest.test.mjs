import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {collectManifest} from '../../scripts/deploy-ecs.mjs';
import {inventoryRuntime,verifyRuntime} from '../../scripts/runtime-manifest.mjs';
const root=mkdtempSync(join(tmpdir(),'runtime-manifest-'));
function write(name,text){mkdirSync(dirname(join(root,name)),{recursive:true});writeFileSync(join(root,name),text);}
for(const name of ['dist/index.js','dist/build-identity.json','public/index.html','public-compressed/index.html.gz','package.json','package-lock.json','scripts/container-healthcheck.mjs'])write(name,name);
write('package.json','{}');
write('.env','fixture secret not inventoried');write('.voltagent/trading.db','fixture database not inventoried');
write('package-lock.json','{}');
write('dist/forward-report.cjs','report');
for (const worker of ['board-curated.cjs','board-storage.cjs','paper-replay.cjs']) {
  for (const inventory of [collectManifest,inventoryRuntime]) {
    assert.throws(()=>inventory(root), error=>error.message.includes(worker), `Must reject missing ${worker}`);
  }
  write(`dist/${worker}`,worker);
}
const deployment=collectManifest(root);
assert(deployment.files['dist/board-curated.cjs'] && deployment.files['dist/board-storage.cjs'] && deployment.files['dist/paper-replay.cjs']);
const baseline=inventoryRuntime(root);assert.equal(baseline.files.length,11);assert(verifyRuntime(root,baseline).ok);
write('dist/runtime-manifest.json',JSON.stringify(baseline));assert(verifyRuntime(root,baseline).ok,'Manifest must not hash itself');
write('public/index.html','stale page');assert.deepEqual(verifyRuntime(root,baseline).changed,['public/index.html']);
write('public/index.html','public/index.html');unlinkSync(join(root,'public-compressed/index.html.gz'));
assert.deepEqual(verifyRuntime(root,baseline).missing,['public-compressed/index.html.gz']);
write('public/new.js','unexpected');assert.deepEqual(verifyRuntime(root,baseline).extra,['public/new.js']);
assert.throws(()=>verifyRuntime(root,{...baseline,files:[...baseline.files,baseline.files[0]]}),/Invalid/);
write('public/.env','fixture');assert.throws(()=>inventoryRuntime(root),/sensitive/);
unlinkSync(join(root,'public/.env'));
const native='vendor/libsql-windows/fixture.tgz';
write('package.json',JSON.stringify({optionalDependencies:{'@libsql/win32-x64-msvc':`file:${native}`}}));
assert.throws(()=>inventoryRuntime(root),/ENOENT/,'Missing native package must fail bundle validation');
write(native,'native package');
const bundled=inventoryRuntime(root);
assert(bundled.files.some(file=>file.path===native));
write(native,'tampered package');
assert.deepEqual(verifyRuntime(root,bundled).changed,[native]);
write('package.json',JSON.stringify({optionalDependencies:{'@libsql/win32-x64-msvc':'file:vendor/libsql-windows/../../../.env'}}));
assert.throws(()=>inventoryRuntime(root),/Invalid bundled/);
console.log('PASS runtime inventory: exact files, native package tampering/missing/path bounds, changed/missing/extra assets, self exclusion and secret boundaries');
