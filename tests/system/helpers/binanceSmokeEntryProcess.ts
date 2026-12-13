import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import type { QuantConfig, QuantSignal } from "../../../src/quant/strategies";
import type { smokeOptions, smokeTransportGuard } from "./binanceSmokeGuard";

export interface SmokeEntryProcessInput {
  options: ReturnType<typeof smokeOptions>;
  limits: ReturnType<typeof smokeTransportGuard>["limits"];
  config: QuantConfig;
  signal: QuantSignal;
  signalId: string;
  environmentId: string;
}

/** Await actual process exit before the supervisor reads or recovers its durable order. */
export async function runSmokeEntryProcess(runtime: string, input: SmokeEntryProcessInput) {
  assert(input.options.execute && input.options.lostEntryResponse && !input.options.nativeTrigger);
  const requestPath=join(runtime,`entry-process-${input.signal.barClose}.json`),resultPath=requestPath+".result.json";
  writeFileSync(requestPath,JSON.stringify(input),{flag:"wx"});
  const require=createRequire(import.meta.url),startedAt=Date.now();
  const child=spawn(process.execPath,["--import",pathToFileURL(require.resolve("tsx")).href,fileURLToPath(new URL("./binanceSmokeEntryWorker.ts",import.meta.url)),requestPath],{
    env:process.env,windowsHide:true,stdio:["ignore","inherit","inherit"],
  });
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;child.kill();},180000);
  const exit=await new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{
    child.once("error",reject);child.once("exit",(code,signal)=>resolve({code,signal}));
  }).finally(()=>clearTimeout(timer));
  const output=existsSync(resultPath)?JSON.parse(readFileSync(resultPath,"utf8")):null;
  return {pid:child.pid,supervisorPid:process.pid,startedAt,exitedAt:Date.now(),...exit,timedOut,output};
}
