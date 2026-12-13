import { Hono, type Context } from "hono";
import type { Client } from "@libsql/client";
import { buildHoldingDiagnostics } from "../quant/holdingDiagnostics";
import { readHoldingQuery } from "../quant/holdingQuery";

export function createQuantHoldingRoutes(authorize: (c: Context) => Response | undefined, db: Client) {
  const app = new Hono();
  let busy = false;
  app.use("*", async (c, next) => {
    const denied = authorize(c); if (denied) return denied;
    c.header("Cache-Control", "no-store"); await next();
  });
  app.get("/", async c => {
    const q = c.req.query();
    const from = Number(q.from), to = Number(q.to), page = Number(q.page || 1), pageSize = Number(q.pageSize || 20);
    const filters = { environment: q.environment || undefined, strategy: q.strategy || undefined,
      strategyVersion: q.version || undefined, exitCategory: q.reason || undefined };
    if (![from, to].every(n => Number.isSafeInteger(n) && n > 0) || from >= to || to - from > 90 * 86400000 ||
        !Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50 ||
        Object.values(filters).some(v => v && !/^[\w:./-]{1,200}$/.test(v)) ||
        filters.environment && !/^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(filters.environment) ||
        q.export !== undefined && q.export !== "true") return c.json({ success: false, message: "查询参数无效；日期跨度最多 90 天" }, 400);
    if (busy) return c.json({ success: false, message: "诊断查询正在进行，请稍后重试" }, 429);
    busy = true;
    try {
      const window = { from, to, ...filters };
      const report = buildHoldingDiagnostics(await readHoldingQuery(db, 20000, window), window);
      const total = report.lifecycles.length;
      return c.json({ success: true, report: { ...report, lifecycles: q.export === "true" ? report.lifecycles : report.lifecycles.slice((page - 1) * pageSize, page * pageSize) },
        total, page, pageSize, filters, scope: "database_snapshot_not_verified_deployed_configuration" });
    } catch (error) {
      const message = error instanceof Error && /读取上限|共享成交/.test(error.message) ? error.message : "诊断读取失败，请检查服务日志或使用离线导出";
      return c.json({ success: false, message }, 503);
    } finally { busy = false; }
  });
  return app;
}
