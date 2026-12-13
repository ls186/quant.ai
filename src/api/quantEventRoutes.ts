import { Hono, type Context } from "hono";
import type { Client } from "@libsql/client";
import { initQuantStorage, quantDb } from "../quant/storage";

/** Filter the complete audit history before paging, so AI activity cannot hide executions. */
export function createQuantEventRoutes(authorize: (c: Context) => Response | undefined, db: Client = quantDb) {
  const app = new Hono();
  app.use("*", async (c, next) => { const denied = authorize(c); if (denied) return denied; await next(); });
  app.get("/", async c => {
    const scope = c.req.query("scope") || "execution", status = c.req.query("status") || "all";
    const page = Number(c.req.query("page") || 1), pageSize = Number(c.req.query("pageSize") || 30);
    const symbol = (c.req.query("symbol") || "").toUpperCase();
    if (!["all", "execution", "ai"].includes(scope) ||
        !["all", "error", "blocked", "opened", "pending", "reduced", "closed", "rolled_back", "evaluated"].includes(status) ||
        !Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        (symbol && !/^[A-Z0-9_\-]{1,40}$/.test(symbol)))
      return c.json({ success: false, message: "事件查询参数无效" }, 400);
    const where: string[] = [], args: string[] = [];
    if (scope === "execution") where.push("strategy NOT IN ('ai_selector','all','portfolio') AND status != 'risk_config_observed'");
    if (scope === "ai") where.push("strategy='ai_selector'");
    if (status !== "all") { where.push("status=?"); args.push(status); }
    if (symbol) { where.push("symbol=?"); args.push(symbol); }
    const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    try {
      await initQuantStorage(db);
      const [count, rows] = await db.batch([
        { sql: `SELECT COUNT(*) AS total FROM quant_events${clause}`, args },
        { sql: `SELECT * FROM quant_events${clause} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`, args: [...args, pageSize, (page - 1) * pageSize] },
      ], "read");
      return c.json({ success: true, events: rows.rows, total: Number(count.rows[0].total), page, pageSize, scope, status });
    } catch (error) { return c.json({ success: false, message: String(error) }, 500); }
  });
  return app;
}
