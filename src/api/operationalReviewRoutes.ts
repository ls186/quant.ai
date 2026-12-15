import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parsePreviewRequest } from "../services/decisionPreview";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({name:"operational-review",level:"info"});
export type OperationalReviewService = {
  diagnostics(): Promise<unknown>;
  preview(request: ReturnType<typeof parsePreviewRequest>): Promise<unknown>;
  history(): Promise<unknown>;
  getPreview?(id: string): Promise<unknown | null>;
};
export function createOperationalReviewRoutes(authorize: (c: Context) => Response | undefined, service: OperationalReviewService,
  options: { now?: () => number; cooldownMs?: number } = {}) {
  const app = new Hono();
  const now = options.now || Date.now;
  let busy = false, nextAllowedAt = 0;
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const denied = authorize(c); if (denied) return denied;
    await next();
  });
  app.use("*", bodyLimit({maxSize:1024,onError:c=>c.json({success:false,message:"请求过大"},413)}));
  app.get("/diagnostics", async c => {
    try { return c.json({success:true,diagnostics:await service.diagnostics()}); }
    catch { logger.warn("运行诊断读取失败"); return c.json({success:false,message:"诊断读取失败，当前状态未知"},503); }
  });
  app.get("/decision-previews", async c => {
    try { return c.json({success:true,records:await service.history()}); }
    catch { return c.json({success:false,message:"预演历史读取失败"},503); }
  });
  app.get("/decision-previews/:id", async c => {
    const id = String(c.req.param("id") || "").trim();
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
      return c.json({success:false,message:"无效的预演记录 ID"},400);
    }
    if (!service.getPreview) {
      return c.json({success:false,message:"当前服务不支持按 ID 读取预演详情"},501);
    }
    try {
      const record = await service.getPreview(id);
      if (!record) return c.json({success:false,message:"未找到对应的预演记录"},404);
      return c.json({success:true,record});
    } catch {
      return c.json({success:false,message:"预演详情读取失败"},503);
    }
  });
  app.post("/decision-preview", async c => {
    let request;
    try { request = parsePreviewRequest(await c.req.json()); }
    catch (error) {
      if (error instanceof Error && error.name === "BodyLimitError") throw error;
      return c.json({success:false,message:"仅接受 symbol（如 BTC / NVDAUSDT）、market 和布尔值 runModel，禁止传入交易动作或覆盖配置"},400);
    }
    if (busy || now() < nextAllowedAt) {
      c.header("Retry-After",String(Math.max(1,Math.ceil((nextAllowedAt-now())/1000))));
      return c.json({success:false,message:"预演正在运行或冷却中，请稍后重试"},429);
    }
    busy = true;
    nextAllowedAt = now() + (options.cooldownMs ?? (request.runModel ? 30000 : 10000));
    try { return c.json({success:true,preview:await service.preview(request)}); }
    catch { logger.warn("决策预演未完成，交易状态未改变"); return c.json({success:false,message:"预演未完成：请检查行情、配置与审计存储；未执行交易"},503); }
    finally { busy = false; }
  });
  return app;
}
