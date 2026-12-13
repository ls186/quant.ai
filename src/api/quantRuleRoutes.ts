import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { listRuleVersions, registerRuleVersion, startRuleShadow, stopRuleShadow } from "../quant/ruleRegistry";
import { verifyRuleShadow } from "../quant/ruleShadowVerification";
import { listRuleExecutionTrials,startRuleExecutionTrial,stopRuleExecutionTrial,rollbackRuleExecutionTrial } from "../quant/ruleExecution";
import { reportRuleExecution } from "../quant/ruleExecutionReport";

export function createQuantRuleRoutes(authorize: (c: Context) => Response | undefined,
  service = { list: listRuleVersions, register: registerRuleVersion, start: startRuleShadow, stop: stopRuleShadow, verify:verifyRuleShadow, trials:listRuleExecutionTrials, executionStart:startRuleExecutionTrial, executionStop:stopRuleExecutionTrial, rollback:rollbackRuleExecutionTrial, report:reportRuleExecution }) {
  const app = new Hono();
  app.use("*", async (c, next) => { const denied = authorize(c); if (denied) return denied; await next(); });
  app.get("/", async c => {
    try { return c.json({ success: true, versions: await service.list(),executionTrials:await service.trials() }); }
    catch (error) { return c.json({ success: false, message: String(error) }, 500); }
  });
  const uuid=/^[a-f0-9-]{36}$/,version=/^qrv_[a-f0-9]{64}$/;
  const actions: Array<{path:string;fields:Record<string,RegExp>;run:(input:Record<string,string>)=>Promise<object>}> = [
    {path:"/register",fields:{researchId:uuid},run:x=>service.register(x.researchId)},
    {path:"/shadow/start",fields:{versionId:version},run:x=>service.start(x.versionId)},
    {path:"/shadow/stop",fields:{runId:uuid},run:x=>service.stop(x.runId)},
    {path:"/shadow/verify",fields:{runId:uuid},run:x=>service.verify(x.runId)},
    {path:"/execution/start",fields:{versionId:version,shadowRunId:uuid},run:x=>service.executionStart(x.versionId,x.shadowRunId)},
    {path:"/execution/stop",fields:{trialId:uuid},run:x=>service.executionStop(x.trialId)},
    {path:"/execution/rollback",fields:{trialId:uuid},run:x=>service.rollback(x.trialId)},
    {path:"/execution/report",fields:{trialId:uuid},run:x=>service.report(x.trialId)},
  ];
  for (const action of actions) app.post(action.path,
    bodyLimit({ maxSize: 512, onError: c => c.json({ success: false, message: "规则请求过大" }, 413) }), async c => {
      let input: unknown;
      try { input = await c.req.json(); }
      catch (error) {
        if (error instanceof SyntaxError) return c.json({ success: false, message: "请求 JSON 无效" }, 400);
        throw error;
      }
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== Object.keys(action.fields).length ||
          !Object.entries(action.fields).every(([key,pattern])=>typeof (input as any)[key]==="string"&&pattern.test((input as any)[key])))
        return c.json({ success: false, message: `请求只接受有效的 ${Object.keys(action.fields).join("、")}` }, 400);
      try { return c.json({ success: true, ...await action.run(input as Record<string,string>) }); }
      catch (error) { return c.json({ success: false, message: String(error) }, 400); }
    });
  return app;
}
