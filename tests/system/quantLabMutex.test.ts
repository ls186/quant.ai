import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createClient } from "@libsql/client";

// Replace only the routes' expensive dynamic imports. Keep auth, HTTP parsing,
// job registration, status and completion on the real application path.
register(new URL("data:text/javascript," + encodeURIComponent(`
  export function resolve(name, context, next) {
    if (context.parentURL?.includes("/api/routes.ts") && [
      "../backtesting/quantLabBacktester", "../backtesting/backtestVerification",
      "../backtesting/scannerLab/service", "../backtesting/quantLabLlm"
    ].includes(name)) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(
        "export const { runQuantLabBacktest, loadQuantLabSimulationInputs, runQuantLabVerificationAsync, getQuantLabRun, diagnoseQuantLabResult, saveQuantLabDiagnosis, running, submit } = globalThis.labFixture"
      ) };
    }
    return next(name, context);
  }
`)));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

let started = gate(), finish = gate(), calls = 0, fail = false, scanning = false;
async function execute() {
  calls++;
  started.open();
  await finish.wait;
  if (fail) throw Error("fixture failure");
  return { id: "fixture" };
}
Object.assign(globalThis, { labFixture: {
  runQuantLabBacktest: execute, loadQuantLabSimulationInputs: async () => ({}),
  runQuantLabVerificationAsync: execute, getQuantLabRun: async () => ({ result: {} }),
  diagnoseQuantLabResult: execute, saveQuantLabDiagnosis: async () => {},
  running: () => scanning, submit: async () => { await execute(); scanning = true; return "scanner"; },
} });

async function main() {
  const password = "offline-lab-test";
  process.env.CLOSE_POSITION_PASSWORD = password;
  const db = createClient({ url: process.env.DATABASE_URL! });
  await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
  db.close();
  const { createApiRoutes } = await import("../../src/api/routes");
  const app = createApiRoutes();
  const login = await app.request("/api/login", { method: "POST", body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const { token } = await login.json() as { token: string };
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const jobs = async () => (await app.request("/api/quant-lab/jobs", { headers })).json() as Promise<any>;
  function post(kind: string, asyncMode = true, delay?: ReturnType<typeof gate>) {
    const path = kind === "scanner" ? "scanner-lab/run" : "quant-lab/" + kind;
    const body = JSON.stringify({ async: asyncMode, ...(kind === "diagnose" && { runId: "fixture" }) });
    const request = new Request("http://localhost/api/" + path, { method: "POST", headers, body });
    const reading = gate();
    if (delay) request.text = async () => { reading.open(); await delay.wait; return body; };
    return { response: app.request(request), reading: reading.wait };
  }


  for (const [winner, loser, asyncMode, shouldFail] of [
    ["run", "verify", true, false], ["verify", "run", true, true],
    ["run", "run", true, true], ["verify", "verify", true, false],
    ["run", "verify", false, true], ["verify", "run", false, false],
    ["diagnose", "run", true, false], ["scanner", "verify", false, true],
    ["scanner", "verify", false, false],
  ] as const) {
    started = gate(); finish = gate(); calls = 0; fail = shouldFail;
    const delay = gate();
    const slow = post(loser, true, delay);
    await slow.reading;
    const fast = post(winner, asyncMode);
    await started.wait;
    let jobId: string | undefined;
    if (asyncMode) {
      const response = await fast.response;
      assert.equal(response.status, 202);
      jobId = (await response.json() as { jobId: string }).jobId;
      assert.ok(jobId);
    }
    delay.open();
    assert.equal((await slow.response).status, 409, winner + " vs " + loser);
    assert.equal(calls, 1);
    const state = await jobs();
    assert.equal(state.running, winner !== "scanner");
    assert.equal(state.activeJob?.jobId, jobId);
    assert.equal((await post("run", false).response).status, 409);
    finish.open();
    if (jobId) {
      while ((await jobs()).running) await new Promise(resolve => setImmediate(resolve));
      const result = await app.request("/api/quant-lab/jobs/" + jobId, { headers });
      assert.equal((await result.json() as { status: string }).status, fail ? "error" : "done");
    } else {
      const expected = winner === "scanner" ? (fail ? 400 : 202) : (fail ? 500 : 200);
      assert.equal((await fast.response).status, expected);
    }
    if (scanning) {
      assert.equal((await post("verify").response).status, 409);
      scanning = false;
    }
  }

}

const timeout = setTimeout(() => { throw Error("Timed out waiting for lab routes"); }, 30000);
main().then(() => { clearTimeout(timeout); console.log("quant lab mutex passed"); process.exit(0); })
  .catch(error => { console.error(error); process.exit(1); });
