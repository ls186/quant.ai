import { Hono, type Context } from "hono";
import type { Client } from "@libsql/client";
import { loadEntrySizingConfig, saveEntrySizingConfig } from "../services/entryRiskSizing";

export function createEntrySizingRoutes(authorize: (c: Context) => Response | undefined, db: Client) {
  const app = new Hono();
  app.use("*", async (c, next) => {const denied = authorize(c); if (denied) return denied; await next();});
  app.get("/", async c => {
    try {
      const config = await loadEntrySizingConfig(db);
      const rows = await db.execute("SELECT value FROM system_config WHERE key LIKE 'audit:entry-sizing:%' ORDER BY updated_at DESC,key DESC LIMIT 100");
      const records = rows.rows.map(row => JSON.parse(String(row.value)));
      return c.json({success:true,config,records});
    } catch (error) {return c.json({success:false,message:String(error)},500);}
  });
  app.put("/", async c => {
    try {return c.json({success:true,config:await saveEntrySizingConfig(db,await c.req.json())});}
    catch (error) {return c.json({success:false,message:String(error)},400);}
  });
  return app;
}
