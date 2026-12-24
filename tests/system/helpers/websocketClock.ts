import { channel } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { before } from "node:test";
import { logger } from "../../../src/utils/loggerUtils";

// All three clients share the default Pino transport. Its initial flush polls
// with setTimeout. Resetting a mock clock during that poll strands the worker
// before its ready event, so finish startup on the real clock first.
before(async () => {
  // VoltAgent can resolve a different Pino version with its own stream symbol.
  const require = createRequire(import.meta.url);
  const { symbols } = createRequire(require.resolve("@voltagent/logger"))("pino");
  const writes = channel("tracing:pino_asJson:start");
  let stream: (EventEmitter & { ready: boolean }) | undefined;
  const capture = (event: unknown) => {
    stream = (event as { instance: Record<symbol, typeof stream> }).instance[symbols.streamSym];
  };
  writes.subscribe(capture);
  try {
    const level = (process.env.NOF1_LOG_LEVEL || process.env.LOG_LEVEL || "").toLowerCase();
    const method = level === "warn" || level === "error" || level === "fatal" ? level : "info";
    logger[method]("WebSocket test clock setup");
  } finally {
    writes.unsubscribe(capture);
  }
  if (!stream) throw new Error("Could not observe the WebSocket logger transport");
  if (!stream.ready) await once(stream, "ready");
});
