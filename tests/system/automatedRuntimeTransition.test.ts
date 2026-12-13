import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createAutomatedRuntimeTransition } from "../../src/system/automatedRuntimeTransition";

const applied: string[] = [];
let releaseScanner!: () => void;
let scannerEntered!: () => void;
const scannerReady = new Promise<void>(resolve => { scannerEntered = resolve; });
const scannerRelease = new Promise<void>(resolve => { releaseScanner = resolve; });
const controller = createAutomatedRuntimeTransition(async (mode: string, isCurrent) => {
  if (mode === "scanner") {
    scannerEntered();
    await scannerRelease;
  }
  if (isCurrent()) applied.push(mode);
}, error => { throw error; });
controller.schedule("stale", 10);

const scannerRun = controller.run("scanner");
await scannerReady;
await controller.run("trading_loop");
releaseScanner();
await scannerRun;
await delay(25);
assert.deepEqual(applied, ["trading_loop"], "Delayed and in-flight starts are superseded by the latest request");
controller.schedule("cancelled", 5);
controller.cancel();
await delay(15);
assert.deepEqual(applied, ["trading_loop"], "A stop invalidates deferred starts");
console.log("PASS automated runtime transition cancellation");
