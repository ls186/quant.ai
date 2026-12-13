import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { resolveFileDatabasePath } from "./fileDatabase";

/** Windows named pipes and Linux abstract sockets are released by the OS on exit. */
export function runtimeGuardEndpoint(databaseUrl:string): string {
 let identity=resolveFileDatabasePath(databaseUrl)||databaseUrl;
 try { identity=realpathSync.native(identity); } catch { /* New database: resolved absolute path is sufficient. */ }
 if(process.platform==="win32")identity=identity.toLowerCase();
 const hash=createHash("sha256").update(identity).digest("hex").slice(0,32);
 return process.platform==="win32"?`\\\\.\\pipe\\quant-ai-${hash}`:process.platform==="linux"?`\0quant-ai-${hash}`:`/tmp/quant-ai-${hash}.sock`;
}
export async function acquireRuntimeInstanceGuard(databaseUrl:string):Promise<Server> {
 const server=createServer(socket=>socket.end());
 await new Promise<void>((resolve,reject)=>{
  server.once("error",(error:NodeJS.ErrnoException)=>{
   if(error.code==="EADDRINUSE")reject(new Error("同一数据库已有 quant.ai 服务运行，请保留一个 npm run dev / 生产服务实例后重试。"));
   else reject(error);
  });
  server.listen(runtimeGuardEndpoint(databaseUrl),()=>resolve());
 });
 server.unref();
 return server;
}
