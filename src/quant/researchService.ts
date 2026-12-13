import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { resolveBacktestCsvPath, assertNoLegacyBacktestCsv } from "../backtesting/backtestPaths";
import { quantDb as db, loadQuantConfig } from "./storage";
import { prepareResearchDataset, researchTrainingContext, validateQuantResearch, QUANT_RESEARCH_POLICY, QUANT_RESEARCH_PROTOCOL } from "./researchReplay";
import { parseQuantRuleProposal } from "./researchProposal";
import { quantResearchPrompt } from "../agents/quantResearchPrompt";
import { generateQuantSelection } from "./aiCompletion";
import { loadRuntimeLlmConfig } from "../agents/llmConfig";
import { getDefaultBacktestCsvPath, loadCandlesFromCsvFile } from "../backtesting/backtestDataService";
import { canAcceptBackgroundJob, enqueueBackgroundJob, getBackgroundJobRunnerStats } from "../services/backgroundJobRunner";
import { createLogger } from "../utils/loggerUtils";
import type { OhlcvCandle } from "../backtesting/intelligentBacktest";
import { CREATE_RESEARCH_WINDOWS_SQL, reserveResearchDataUse, type ResearchDataUse } from "./researchEvidence";
import { freezeQuantExitRisk } from "./exitPolicy";
import { loadResearchFunding, type ResearchFunding } from "./researchFunding";
import { quantEnvironment } from "./environment";
import { scannerUsesMainnet } from "../services/scannerMarketSource";
import { loadResearchInstrument } from "./researchInstrument";
import { quantSimulationSource, validateSimulationInstrument, type SimulationInstrument } from "./simulationExecution";

const logger = createLogger({ name: "quant-research", level: "info" });
let initialized: Promise<unknown> | undefined;
export function initQuantResearchStorage() {
	return initialized ||= db.batch([
		`CREATE TABLE IF NOT EXISTS quant_rule_research (
		 id TEXT PRIMARY KEY, symbol TEXT NOT NULL, timeframe TEXT NOT NULL, status TEXT NOT NULL,
		 dataset_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL, proposal_json TEXT, proposal_hash TEXT,
		 response_text TEXT, report_json TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
		"CREATE INDEX IF NOT EXISTS quant_rule_research_created ON quant_rule_research(created_at)",
		"CREATE INDEX IF NOT EXISTS quant_rule_research_dataset ON quant_rule_research(dataset_hash)",
		"CREATE UNIQUE INDEX IF NOT EXISTS quant_rule_research_active ON quant_rule_research((1)) WHERE status IN ('queued','generating','validating')",
		CREATE_RESEARCH_WINDOWS_SQL,
		"CREATE INDEX IF NOT EXISTS quant_research_window_symbol ON quant_research_windows(symbol,source_from,source_through)",
	], "write").catch(error => { initialized = undefined; throw error; });
}

async function expireInterruptedResearch() {
	await initQuantResearchStorage();
	await db.execute({ sql: "UPDATE quant_rule_research SET status='interrupted',error='研究超时或进程中断；没有采用规则',updated_at=? WHERE status IN ('queued','generating','validating') AND updated_at<?", args: [Date.now(), Date.now() - 30 * 60000] });
}

type ResearchDependencies = {
	loadCandles?: (symbol: string, timeframe: "1m" | "5m" | "15m") => Promise<OhlcvCandle[]>;
	loadFunding?: (symbol: string, from: number, through: number) => Promise<ResearchFunding>;
	loadInstrument?: (symbol: string) => Promise<SimulationInstrument>;
	complete?: (prompt: string) => Promise<string>;
};

export async function loadResearchCandles(symbol: string, timeframe: "1m" | "5m" | "15m") {
	// Reuse the data page's saved primary source, which can be outside the multi-timeframe cache.
	const { loadBacktestConfig } = await import("../backtesting/backtestScheduler");
	const config = await loadBacktestConfig();
	const matches = [symbol, `${symbol}_USDT`, `${symbol}-USDT`, `${symbol}USDT`].includes(config.symbol.trim().toUpperCase())
		&& config.dataTimeframe.trim().toLowerCase() === timeframe;
	const configuredPath = resolveBacktestCsvPath(config.csvPath);
	// Cache paths encode their identity independently of the editable backtest config.
	// Recognize both separators so a copied Windows path cannot bypass this on Linux.
	const cacheIdentity = config.csvPath.replaceAll("\\", "/").match(/(?:^|\/)data_cache\/(?:backtest\/)?([A-Z0-9]+)USDT\/([0-9]+[mhdw])\.csv$/i);
	if (matches && cacheIdentity && (cacheIdentity[1].toUpperCase() !== symbol || cacheIdentity[2].toLowerCase() !== timeframe)) {
		throw new Error(`研究请求 ${symbol} ${timeframe} 与回测 CSV 路径标识 ${cacheIdentity[1].toUpperCase()} ${cacheIdentity[2]} 不匹配（数据文件：${configuredPath}）。请在回测数据页修正并保存币种、周期与 CSV 路径后重试`);
	}
	const pathKey = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
	const candidates = [
		...(matches ? [{ filePath: configuredPath, kind: "backtest_config" }] : []),
		{ filePath: getDefaultBacktestCsvPath(`${symbol}_USDT`, timeframe), kind: "multi_timeframe_cache" },
		{ filePath: path.resolve("data_cache", `${symbol}USDT`, `${timeframe}.csv`), kind: "local_cache" },
	].filter(source => matches || pathKey(source.filePath) !== pathKey(configuredPath));
	const checked = new Set<string>();
	for (const source of candidates) {
		if (checked.has(pathKey(source.filePath))) continue;
		checked.add(pathKey(source.filePath));
		try {
			assertNoLegacyBacktestCsv(source.filePath);
			const stat = statSync(source.filePath);
			if (!stat.isFile()) throw new Error("数据路径不是文件");
			if (stat.size > 20 * 1024 * 1024) throw new Error("本地数据文件超过 20MB，请先整理研究窗口");
			const candles = loadCandlesFromCsvFile(source.filePath).slice(-10000);
			return { candles, source };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw new Error(`读取 ${symbol} ${timeframe} 本地数据失败（${source.filePath}）：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const mismatch = matches ? "" : `；回测主数据配置为 ${config.symbol} ${config.dataTimeframe}，与研究请求不匹配，未读取 ${configuredPath}`;
	throw new Error(`缺少 ${symbol} ${timeframe} 本地回测数据；已检查：${[...new Set(candidates.map(source => source.filePath))].join("；")}${mismatch}。请核对回测数据页保存的币种、周期与 CSV 路径`);
}

export async function startQuantResearch(input: unknown, dependencies: ResearchDependencies = {}) {
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "symbol")) throw new Error("研究请求只接受 symbol");
	const symbol = (input as { symbol?: unknown }).symbol;
	if (typeof symbol !== "string" || !/^[A-Z0-9]{2,20}$/.test(symbol)) throw new Error("请输入不带 USDT 后缀的币种，例如 BTC");
	if (getBackgroundJobRunnerStats().mode === "external") throw new Error("规则研究暂不支持外部任务执行器");
	if (!canAcceptBackgroundJob()) throw new Error("后台任务队列已满");
	await expireInterruptedResearch();
	const config = await loadQuantConfig();
	const loaded = dependencies.loadCandles
		? { candles: await dependencies.loadCandles(symbol, config.timeframe), source: null }
		: await loadResearchCandles(symbol, config.timeframe);
	let data: ReturnType<typeof prepareResearchDataset>;
	try { data = prepareResearchDataset(loaded.candles, config.timeframe); }
	catch (error) {
		if (!loaded.source) throw error;
		throw new Error(`研究 ${symbol} ${config.timeframe}：${error instanceof Error ? error.message : String(error)}（数据文件：${loaded.source.filePath}）`);
	}
	const id = randomUUID(), now = Date.now();
	const environment = quantEnvironment(), fundingSource = `${environment.exchange}:${scannerUsesMainnet() ? "live" : environment.network}`;
	const exitRisk = freezeQuantExitRisk({ maxHoldingHours: 4 });
	let dataUse: ResearchDataUse;
	// Freeze the dataset, split, protocol and account configuration before the AI sees any data.
	const snapshot = { protocol: QUANT_RESEARCH_PROTOCOL, policy: QUANT_RESEARCH_POLICY, config, data, exitRisk, source: loaded.source,
		fundingSource, replay: { engine: "historical_ohlcv", selection: "rules", singleStrategy: true, fundingIncluded: false } };
	const tx = await db.transaction("write");
	try {
		dataUse = await reserveResearchDataUse(tx, id, symbol, data);
		await tx.execute({ sql: "INSERT INTO quant_rule_research(id,symbol,timeframe,status,dataset_hash,snapshot_json,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?,?)",
			args: [id, symbol, config.timeframe, data.hash, JSON.stringify({ ...snapshot, dataUse }), now, now] });
		await tx.commit();
	} catch (error) {
		if (/UNIQUE constraint failed/i.test(String(error))) throw new Error("已有规则研究正在进行，请等待完成");
		throw error;
	} finally { tx.close(); }
	const job = enqueueBackgroundJob({ id, kind: "quant_rule_research", run: async () => {
		try {
			const started = await db.execute({ sql: "UPDATE quant_rule_research SET status='generating',updated_at=? WHERE id=? AND status='queued'", args: [Date.now(), id] });
			if (!started.rowsAffected) return;
			const funding = await (dependencies.loadFunding ?? loadResearchFunding)(symbol,data.candles[0].timestamp,data.candles.at(-1)!.timestamp+data.duration);
			if (funding.contract!==`${symbol}_USDT` || funding.source!==fundingSource) throw new Error("历史资金费币种或行情来源与冻结研究不一致");
			const instrument = await (dependencies.loadInstrument ?? loadResearchInstrument)(symbol);
			validateSimulationInstrument(instrument, `${symbol}_USDT`, fundingSource, Date.now());
			if (quantSimulationSource() !== fundingSource) throw new Error("研究行情来源已变化，请重新发起研究");
			data = prepareResearchDataset(data.candles,config.timeframe,Date.now(),funding,instrument);
			const funded = await db.execute({sql:"UPDATE quant_rule_research SET dataset_hash=?,snapshot_json=?,updated_at=? WHERE id=? AND status='generating'",
				args:[data.hash,JSON.stringify({...snapshot,data,dataUse,replay:{...snapshot.replay,fundingIncluded:true}}),Date.now(),id]});
			if (!funded.rowsAffected) return;
			const prompt = quantResearchPrompt(config.strategies, { ...researchTrainingContext(data), allowedDirection: config.direction,
				costs: { feeBpsPerSide: config.feeBpsPerSide, slippageBpsPerSide: config.slippageBpsPerSide, maxSpreadBps: config.maxSpreadBps } });
			const llm = dependencies.complete ? undefined : await loadRuntimeLlmConfig();
			const request = { protocol: QUANT_RESEARCH_PROTOCOL, model: llm?.modelName || "injected-test-completion", prompt,
				promptHash: createHash("sha256").update(prompt).digest("hex") };
			const recorded = await db.execute({ sql: "UPDATE quant_rule_research SET snapshot_json=json_set(snapshot_json,'$.request',json(?)),updated_at=? WHERE id=? AND status='generating'", args: [JSON.stringify(request), Date.now(), id] });
			if (!recorded.rowsAffected) return;
			const response = dependencies.complete ? await dependencies.complete(prompt) : await generateQuantSelection(prompt, llm!);
			await db.execute({ sql: "UPDATE quant_rule_research SET response_text=? WHERE id=?", args: [response.slice(0, 12000), id] });
			const proposal = parseQuantRuleProposal(response, config.strategies);
			const hash = createHash("sha256").update(JSON.stringify({ protocol: QUANT_RESEARCH_PROTOCOL, proposal })).digest("hex");
			const validating = await db.execute({ sql: "UPDATE quant_rule_research SET status='validating',proposal_json=?,proposal_hash=?,updated_at=? WHERE id=? AND status='generating'",
				args: [JSON.stringify(proposal), hash, Date.now(), id] });
			if (!validating.rowsAffected) return;
			const report = await validateQuantResearch(data, config, proposal, dataUse, exitRisk);
			await db.execute({ sql: "UPDATE quant_rule_research SET status='completed',report_json=?,updated_at=? WHERE id=? AND status='validating'", args: [JSON.stringify(report), Date.now(), id] });
			logger.info({ id, conclusion: report.conclusion }, "量化规则研究完成，等待后续验证");
		} catch (error) {
			await db.execute({ sql: "UPDATE quant_rule_research SET status='failed',error=?,updated_at=? WHERE id=? AND status IN ('queued','generating','validating')", args: [String(error).slice(0, 2000), Date.now(), id] });
			logger.warn({ id, error: String(error) }, "量化规则研究失败，已保存尝试记录");
		}
	} });
	if (!job.accepted || job.reason === "external_runner") {
		await db.execute({ sql: "UPDATE quant_rule_research SET status='failed',error=?,updated_at=? WHERE id=?", args: [job.reason || "后台任务未被接受", Date.now(), id] });
		throw new Error("后台任务未被接受，研究记录已保留");
	}
	return { id, status: "queued" };
}

export async function listQuantResearch() {
	await expireInterruptedResearch();
	const result = await db.execute(`SELECT id,symbol,timeframe,status,dataset_hash,proposal_json,proposal_hash,report_json,error,created_at,updated_at,
	 json_extract(snapshot_json,'$.source') AS source_json,
	 json_extract(snapshot_json,'$.dataUse') AS data_use_json,
	 COALESCE((SELECT COUNT(*) FROM quant_research_windows b JOIN quant_research_windows w ON w.research_id=a.id
	  WHERE b.symbol=w.symbol AND b.source_from=w.source_from AND b.source_through=w.source_through GROUP BY w.research_id),
	  (SELECT COUNT(*) FROM quant_rule_research b WHERE b.dataset_hash=a.dataset_hash)) AS dataset_attempts
	 FROM quant_rule_research a ORDER BY created_at DESC,id DESC LIMIT 20`);
	return result.rows.map(row => {
		const report = row.report_json ? JSON.parse(String(row.report_json)) : undefined;
		return { id: row.id, symbol: row.symbol, timeframe: row.timeframe, status: row.status, datasetHash: row.dataset_hash,
			source: row.source_json ? JSON.parse(String(row.source_json)) : undefined,
			dataUse: row.data_use_json ? JSON.parse(String(row.data_use_json)) : undefined,
			proposalHash: row.proposal_hash, datasetAttempts: Number(row.dataset_attempts), error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
			proposal: row.proposal_json ? JSON.parse(String(row.proposal_json)) : undefined,
			report: report ? { protocol: report.protocol, currentProtocol: QUANT_RESEARCH_PROTOCOL,
				conclusion: report.conclusion, checks: report.checks, limitations: report.limitations, window: report.window, funding:report.funding ?? null, quantityConstraints:report.quantityConstraints ?? null,
				training: report.training.metrics, validation: report.validation.metrics, baseline: report.baseline.metrics, stress: report.stress.metrics,
				rolling: report.rolling ? { proposalFrozen: true, refitting: false, folds: report.rolling.folds.map((f: any) => ({ from: f.from, through: f.through,
					candidate: f.candidate.metrics, baseline: f.baseline.metrics, stress: f.stress.metrics })) } : undefined } : undefined };
	});
}

export async function getQuantResearch(id: string) {
	await initQuantResearchStorage();
	const result = await db.execute({ sql: "SELECT * FROM quant_rule_research WHERE id=?", args: [id] });
	const row = result.rows[0];
	if (!row) return null;
	return { id: row.id, status: row.status, symbol: row.symbol, datasetHash: row.dataset_hash, proposalHash: row.proposal_hash,
		snapshot: JSON.parse(String(row.snapshot_json)), proposal: row.proposal_json ? JSON.parse(String(row.proposal_json)) : null,
		report: row.report_json ? JSON.parse(String(row.report_json)) : null, response: row.response_text, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at };
}
