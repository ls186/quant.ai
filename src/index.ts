// Bootstrap barriers must complete before business modules capture environment values.
import { QUANT_AUDIT_WORKER_ARG } from "./quant/auditReader";

if (process.argv[2] === QUANT_AUDIT_WORKER_ARG) {
  if (!process.send) throw new Error("Quant audit worker requires a parent IPC channel");
  const { runQuantAuditWorker } = await import("./quant/auditWorker");
  await runQuantAuditWorker();
} else {
  await import("dotenv/config");
  await import("./database/startupPreflight");
  await import("./config/loadStartupSettings");
  await import("./server");
}
