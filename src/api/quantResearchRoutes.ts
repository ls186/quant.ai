import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getQuantResearch, listQuantResearch, startQuantResearch } from "../quant/researchService";
import {
	getQuantResearchPipelineStatus,
	triggerQuantResearchPipelineRun,
} from "../scheduler/quantResearchPipelineScheduler";

export function createQuantResearchRoutes(
	authorize: (c: Context) => Response | undefined,
	service: {
		get: typeof getQuantResearch;
		list: typeof listQuantResearch;
		start: typeof startQuantResearch;
		pipelineStatus?: typeof getQuantResearchPipelineStatus;
		pipelineRun?: typeof triggerQuantResearchPipelineRun;
	} = {
		get: getQuantResearch,
		list: listQuantResearch,
		start: startQuantResearch,
		pipelineStatus: getQuantResearchPipelineStatus,
		pipelineRun: triggerQuantResearchPipelineRun,
	},
) {
	const app = new Hono();
	app.use("*", async (c, next) => { const denied = authorize(c); if (denied) return denied; await next(); });
	app.get("/", async c => {
		try { return c.json({ success: true, records: await service.list() }); }
		catch (error) { return c.json({ success: false, message: String(error) }, 500); }
	});
	app.post("/", bodyLimit({ maxSize: 512, onError: c => c.json({ success: false, message: "研究请求过大" }, 413) }), async c => {
		let input: unknown;
		try { input = await c.req.json(); }
		catch (error) {
			if (error instanceof SyntaxError) return c.json({ success: false, message: "请求 JSON 无效" }, 400);
			throw error; // Let the size-limit middleware handle stream errors, including chunked requests.
		}
		try { return c.json({ success: true, ...await service.start(input) }, 202); }
		catch (error) { return c.json({ success: false, message: String(error) }, 400); }
	});
	app.get("/pipeline", async c => {
		try {
			const statusFn = service.pipelineStatus ?? getQuantResearchPipelineStatus;
			return c.json({ success: true, pipeline: await statusFn() });
		} catch (error) {
			return c.json({ success: false, message: String(error) }, 500);
		}
	});
	app.post("/pipeline/run", bodyLimit({ maxSize: 512, onError: c => c.json({ success: false, message: "研究流水线请求过大" }, 413) }), async c => {
		let input: Record<string, unknown> = {};
		const rawText = await c.req.text();
		if (rawText.trim()) {
			try {
				const parsed = JSON.parse(rawText);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					return c.json({ success: false, message: "请求体必须是 JSON 对象" }, 400);
				}
				input = parsed as Record<string, unknown>;
			} catch {
				return c.json({ success: false, message: "请求 JSON 无效" }, 400);
			}
		}
		const allowedKeys = new Set(["symbol", "reconcileOnly"]);
		if (Object.keys(input).some(key => !allowedKeys.has(key))) {
			return c.json({ success: false, message: "流水线请求只接受 symbol 或 reconcileOnly" }, 400);
		}
		if (input.symbol !== undefined && (typeof input.symbol !== "string" || !/^[A-Z0-9]{2,20}$/.test(input.symbol.trim().toUpperCase()))) {
			return c.json({ success: false, message: "symbol 须为不带 USDT 后缀的币种，例如 BTC" }, 400);
		}
		if (input.reconcileOnly !== undefined && typeof input.reconcileOnly !== "boolean") {
			return c.json({ success: false, message: "reconcileOnly 必须是布尔值" }, 400);
		}
		try {
			const runFn = service.pipelineRun ?? triggerQuantResearchPipelineRun;
			const run = await runFn({
				...(input.symbol ? { symbol: String(input.symbol).trim().toUpperCase() } : {}),
				...(input.reconcileOnly !== undefined ? { reconcileOnly: Boolean(input.reconcileOnly) } : {}),
			});
			return c.json({ success: true, run }, 202);
		} catch (error) {
			return c.json({ success: false, message: String(error) }, 400);
		}
	});
	app.get("/:id", async c => {
		const id = c.req.param("id");
		if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ success: false, message: "研究 ID 无效" }, 400);
		try {
			const record = await service.get(id);
			return record ? c.json({ success: true, record }) : c.json({ success: false, message: "研究记录不存在" }, 404);
		} catch (error) { return c.json({ success: false, message: String(error) }, 500); }
	});
	return app;
}
