import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,createWriteStream,writeFileSync,readFileSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {safetySuites} from './safety-suites.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const suite=process.argv[2] || 'all';
if(suite!=='all'&&!Object.hasOwn(safetySuites,suite))throw Error('Usage: node scripts/run-safety-suite.mjs [fast|core|migration|resources|all]');
const files=suite==='all'?Object.values(safetySuites).flat():safetySuites[suite];
const isolated=mkdtempSync(join(tmpdir(),'quant-safety-suite-'));
const output=join(root,'reports','core-safety',`${new Date().toISOString().replace(/[:.]/g,'-')}-${suite}`);
mkdirSync(output,{recursive:true});
// Pass OS plumbing only. Never inherit exchange/model credentials, NODE_OPTIONS, proxy settings or a live DB.
const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i.test(key)));
environment.DOTENV_CONFIG_PATH=join(isolated,'no-project-env');
environment.NODE_ENV='test';environment.CI='true';
const preload=pathToFileURL(join(root,'tests/system/helpers/safetyPreload.mjs')).href;
const results=[];
for(const file of files){
  const log=join(output,`${file}.log`),stream=createWriteStream(log),started=Date.now();
  const result=await new Promise(resolveResult=>{
    const memoryTest=file==='scannerMemory.test.ts';
    const longTest=memoryTest || file==='reportGateSchedulerRecovery.test.ts';
    const child=spawn(process.execPath,[...(memoryTest?['--expose-gc']:[]),'--import',preload,'--import',import.meta.resolve('tsx'),join(root,'tests/system',file)],{cwd:root,env:environment,windowsHide:true,stdio:['ignore','pipe','pipe']});
    child.stdout.pipe(stream,{end:false});child.stderr.pipe(stream,{end:false});
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},longTest?300000:120000);
    child.on('error',error=>{stream.write(`Failed to launch: ${error.message}\n`);});
    child.on('close',(code,signal)=>{clearTimeout(timer);stream.end(()=>resolveResult({file,code,signal,timedOut,durationMs:Date.now()-started,log}));});
  });
  results.push(result);
  console.log(`${result.code===0?'PASS':'FAIL'} ${file} (${result.durationMs}ms)`);
  if(result.code!==0)console.log(readFileSync(log,'utf8').split(/\r?\n/).slice(-24).join('\n'));
}
writeFileSync(join(output,'results.json'),JSON.stringify({suite,results},null,2));
const xml=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const failed=results.filter(r=>r.code!==0).length;
writeFileSync(join(output,'junit.xml'),`<?xml version="1.0" encoding="UTF-8"?><testsuite name="${xml(suite)}" tests="${results.length}" failures="${failed}">${results.map(r=>`<testcase name="${xml(r.file)}" time="${r.durationMs/1000}">${r.code===0?'':`<failure message="${xml(r.timedOut?'Timed out':`Exit ${r.code}, signal ${r.signal}`)}">See ${xml(r.file)}.log</failure>`}</testcase>`).join('')}</testsuite>`);
const summary=`## ${suite} regression\n\n${results.length-failed}/${results.length} passed.\n\n| Test | Result | Duration |\n| --- | --- | --- |\n${results.map(r=>`| ${r.file} | ${r.code===0?'PASS':'FAIL'} | ${(r.durationMs/1000).toFixed(1)}s |`).join('\n')}\n`;
writeFileSync(join(output,'summary.md'),summary);
if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,summary);
console.log(`Reports: ${output}`);
process.exitCode=results.some(r=>r.code!==0)?1:0;
