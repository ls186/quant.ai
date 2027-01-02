// Read-only inventory/verification of deployable files; never traverses databases or environment files.
import {createHash} from 'node:crypto';
import {lstatSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,join,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundledNativeFiles} from './bundled-native-files.mjs';

const directories=['dist','public','public-compressed'];
const files=['package.json','package-lock.json','scripts/container-healthcheck.mjs'];
const manifestPath='dist/runtime-manifest.json';
export function inventoryRuntime(root) {
  root=resolve(root);const result=[];
  if(lstatSync(root).isSymbolicLink()||lstatSync(join(root,'scripts')).isSymbolicLink())throw new Error('Runtime root/scripts symlink is not supported');
  const visit=path=>{
    const name=relative(root,path).replaceAll('\\','/');
    if(name===manifestPath)return;
    if(name.split('/').some(part=>part.startsWith('.'))||/\.(?:db|sqlite|sqlite3|pem|key)(?:-|$)/i.test(name))throw new Error(`Unexpected sensitive runtime path: ${name}`);
    const info=lstatSync(path);
    if(info.isSymbolicLink())throw new Error(`Runtime symlink is not supported: ${name}`);
    if(info.isDirectory()){for(const child of readdirSync(path).sort())visit(join(path,child));return;}
    if(!info.isFile())throw new Error(`Not a regular runtime file: ${name}`);
    result.push({path:name,bytes:info.size,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')});
  };
  for(const name of [...directories,...files,...bundledNativeFiles(root)])visit(join(root,name));
  for(const required of ['dist/index.js','dist/build-identity.json','dist/board-curated.cjs','dist/board-storage.cjs','dist/paper-replay.cjs','public/index.html'])
    if(!result.some(file=>file.path===required))throw new Error(`Missing runtime file: ${required}`);
  return {version:1,scope:'runtime-files',files:result.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0),
    limitations:['Does not validate dependencies, secrets, runtime config, database, process topology or exchange state.',
      'Integrity comparison only; a manifest is not a signature or proof of deployment authorization.']};
}
export function verifyRuntime(root,expected) {
  if(expected?.version!==1||expected?.scope!=='runtime-files'||!Array.isArray(expected.files))throw new Error('Invalid runtime manifest');
  const paths=new Set();
  for(const file of expected.files){
    if(typeof file.path!=='string'||paths.has(file.path)||!Number.isSafeInteger(file.bytes)||file.bytes<0||! /^[a-f0-9]{64}$/.test(file.sha256))throw new Error('Invalid runtime manifest file');
    paths.add(file.path);
  }
  const actual=inventoryRuntime(root),left=new Map(expected.files.map(file=>[file.path,file])),right=new Map(actual.files.map(file=>[file.path,file]));
  const missing=[...left.keys()].filter(path=>!right.has(path));
  const extra=[...right.keys()].filter(path=>!left.has(path));
  const changed=actual.files.filter(file=>left.has(file.path)&&(file.sha256!==left.get(file.path).sha256||file.bytes!==left.get(file.path).bytes)).map(file=>file.path);
  return {ok:!missing.length&&!extra.length&&!changed.length,files:actual.files.length,missing,extra,changed};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    const [mode,root,path]=process.argv.slice(2);
    if(!['create','verify'].includes(mode)||!root||!path||process.argv.length!==5)throw new Error('Usage: node scripts/runtime-manifest.mjs create|verify bundle-root manifest.json');
    if(mode==='create'){
      const manifest=inventoryRuntime(root);writeFileSync(path,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
      console.log(JSON.stringify({ok:true,files:manifest.files.length,manifest:resolve(path)}));
    }else{
      const result=verifyRuntime(root,JSON.parse(readFileSync(path,'utf8')));console.log(JSON.stringify(result,null,2));process.exitCode=result.ok?0:2;
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
}
