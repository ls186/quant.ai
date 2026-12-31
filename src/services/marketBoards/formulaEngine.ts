import type { CrossExchangeArbRow, MarketBoardRow } from "./types";

/**
 * Safe, explainable AST formula & ranked-percentile template engine (v2 Section 5.3).
 *
 * Hard security & numerical invariants:
 * - ZERO `eval`, ZERO `new Function`, ZERO dynamic property access, ZERO implicit network IO.
 * - Strict compile caps: <= 256 chars, <= 64 AST nodes, <= 8 nesting depth, <= 16 constants.
 * - Strictly allowlisted fields per scope (single-venue vs cross-venue).
 * - Missing values NEVER become 0 silently: missing fields, division by zero, or non-finite values
 *   yield `{ value: null, reason }` with explicit exclusion accounting.
 * - Ranked-percentile weighted templates convert heterogeneous fields to [0, 100] within the
 *   locked candidate universe before combining weights.
 */

export const FORMULA_MAX_LENGTH = 256;
export const FORMULA_MAX_NODES = 64;
export const FORMULA_MAX_DEPTH = 8;
export const FORMULA_MAX_CONSTANTS = 16;
// Up to six directions for each underlying. Never silently rank a prefix.
export const FORMULA_MAX_CANDIDATES = 12_000;
export const FORMULA_COMPILE_CACHE_MAX = 128;

export const SINGLE_FORMULA_FIELDS = Object.freeze([
	"price",
	"spreadBps",
	"priceChange5m",
	"priceChange15m",
	"priceChange1h",
	"priceChange24h",
	"quoteVolume24h",
	"amplitude24hPct",
	"rangePos24h",
	"fundingDailyPct",
	"fundingAnnualizedPct",
	"basisBps",
	"openInterestUsd",
	"oiChange15mPct",
	"listedDays",
] as const);

export const CROSS_FORMULA_FIELDS = Object.freeze([
	"dailyFundingSpreadPct",
	"annualizedSpreadPct",
	"entryPriceSpreadBps",
	"maxPriceSpreadBps",
	"estimatedRoundTripCostBps",
	"breakEvenDays",
	"minLegVolume24h",
	"arbScore",
] as const);

const SINGLE_FIELD_SET = new Set<string>(SINGLE_FORMULA_FIELDS);
const CROSS_FIELD_SET = new Set<string>(CROSS_FORMULA_FIELDS);
const ALLOWED_FUNCTIONS = new Map<string, { minArgs: number; maxArgs: number }>([
	["min", { minArgs: 2, maxArgs: 4 }],
	["max", { minArgs: 2, maxArgs: 4 }],
	["abs", { minArgs: 1, maxArgs: 1 }],
	["clamp", { minArgs: 3, maxArgs: 3 }],
]);

export interface WeightedTemplateFactor {
	field: string;
	weight: number;
	higherIsBetter: boolean;
}

export interface WeightedFormulaTemplate {
	id: string;
	label: string;
	scope: "single" | "cross";
	minSamples: number;
	factors: ReadonlyArray<WeightedTemplateFactor>;
	description: string;
}

export const WEIGHTED_FORMULA_TEMPLATES: ReadonlyArray<WeightedFormulaTemplate> = Object.freeze([
	{
		id: "single_momentum_quality",
		label: "动量与流动性质量均衡",
		scope: "single",
		minSamples: 5,
		factors: [
			{ field: "priceChange24h", weight: 0.4, higherIsBetter: true },
			{ field: "quoteVolume24h", weight: 0.35, higherIsBetter: true },
			{ field: "spreadBps", weight: 0.25, higherIsBetter: false },
		],
		description: "同组内先转分位（0-100），综合 24H 涨幅、成交额与低点差",
	},
	{
		id: "single_carry_liquidity",
		label: "费率收益与盘口质量",
		scope: "single",
		minSamples: 5,
		factors: [
			{ field: "fundingAnnualizedPct", weight: 0.45, higherIsBetter: true },
			{ field: "quoteVolume24h", weight: 0.3, higherIsBetter: true },
			{ field: "spreadBps", weight: 0.25, higherIsBetter: false },
		],
		description: "同组内分位加权年化费率、流动性与低滑点",
	},
	{
		id: "cross_arb_quality",
		label: "跨所费率差与入场价差综合",
		scope: "cross",
		minSamples: 3,
		factors: [
			{ field: "annualizedSpreadPct", weight: 0.4, higherIsBetter: true },
			{ field: "entryPriceSpreadBps", weight: 0.3, higherIsBetter: true },
			{ field: "minLegVolume24h", weight: 0.2, higherIsBetter: true },
			{ field: "estimatedRoundTripCostBps", weight: 0.1, higherIsBetter: false },
		],
		description: "同组内分位加权归一化年化费率差、入场盘口价差、最弱腿成交额与低成本",
	},
]);

export type FormulaNode =
	| { kind: "number"; value: number }
	| { kind: "field"; name: string }
	| { kind: "unary"; op: "-" | "+"; arg: FormulaNode }
	| { kind: "binary"; op: "+" | "-" | "*" | "/"; left: FormulaNode; right: FormulaNode }
	| { kind: "call"; fn: "min" | "max" | "abs" | "clamp"; args: FormulaNode[] };

export interface CompiledFormula {
	source: string;
	scope: "single" | "cross";
	ast: FormulaNode;
	referencedFields: string[];
	nodeCount: number;
	maxDepth: number;
	constantCount: number;
}

export class FormulaValidationError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

type Token =
	| { type: "num"; value: number; pos: number }
	| { type: "ident"; value: string; pos: number }
	| { type: "op"; value: "+" | "-" | "*" | "/"; pos: number }
	| { type: "lparen"; pos: number }
	| { type: "rparen"; pos: number }
	| { type: "comma"; pos: number };

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "(") {
			tokens.push({ type: "lparen", pos: i++ });
			continue;
		}
		if (ch === ")") {
			tokens.push({ type: "rparen", pos: i++ });
			continue;
		}
		if (ch === ",") {
			tokens.push({ type: "comma", pos: i++ });
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
			tokens.push({ type: "op", value: ch, pos: i++ });
			continue;
		}
		// Reject member access `.` unless part of a numeric literal
		if (ch === ".") {
			throw new FormulaValidationError("forbidden_syntax", "禁止属性访问或以小数点开头，请使用标准数字与白名单字段");
		}
		if (ch >= "0" && ch <= "9") {
			let end = i;
			let sawDot = false;
			while (end < source.length) {
				const c = source[end];
				if (c >= "0" && c <= "9") {
					end++;
				} else if (c === "." && !sawDot) {
					sawDot = true;
					end++;
				} else {
					break;
				}
			}
			const raw = source.slice(i, end);
			const n = Number(raw);
			if (!Number.isFinite(n) || Math.abs(n) > 1e12) {
				throw new FormulaValidationError("invalid_number", `数字常量无效或越界: ${raw}`);
			}
			tokens.push({ type: "num", value: n, pos: i });
			i = end;
			continue;
		}
		if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
			let end = i;
			while (end < source.length) {
				const c = source[end];
				if ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_") {
					end++;
				} else {
					break;
				}
			}
			const ident = source.slice(i, end);
			if (source[end] === ".") {
				throw new FormulaValidationError("forbidden_member_access", `禁止属性访问: ${ident}.`);
			}
			tokens.push({ type: "ident", value: ident, pos: i });
			i = end;
			continue;
		}
		throw new FormulaValidationError("illegal_char", `公式包含不支持的字符: ${ch}`);
	}
	return tokens;
}

const compileCache = new Map<string, CompiledFormula>();

export function compileFormulaExpression(source: string, scope: "single" | "cross"): CompiledFormula {
	const trimmed = String(source ?? "").trim();
	if (!trimmed) {
		throw new FormulaValidationError("empty_formula", "公式不能为空");
	}
	if (trimmed.length > FORMULA_MAX_LENGTH) {
		throw new FormulaValidationError("formula_too_long", `公式长度超出上限（最多 ${FORMULA_MAX_LENGTH} 字符）`);
	}

	const cacheKey = `${scope}|${trimmed}`;
	const cached = compileCache.get(cacheKey);
	if (cached) return cached;

	const tokens = tokenize(trimmed);
	if (!tokens.length) {
		throw new FormulaValidationError("empty_formula", "公式不能为空");
	}

	const allowedFields = scope === "cross" ? CROSS_FIELD_SET : SINGLE_FIELD_SET;
	let pos = 0;
	let nodeCount = 0;
	let maxDepth = 0;
	let constantCount = 0;
	const referencedFields = new Set<string>();

	const bumpNode = (depth: number) => {
		nodeCount++;
		if (depth > maxDepth) maxDepth = depth;
		if (nodeCount > FORMULA_MAX_NODES) {
			throw new FormulaValidationError("too_many_nodes", `公式节点数超出上限（最多 ${FORMULA_MAX_NODES} 个节点）`);
		}
		if (depth > FORMULA_MAX_DEPTH) {
			throw new FormulaValidationError("depth_exceeded", `公式嵌套深度超出上限（最多 ${FORMULA_MAX_DEPTH} 层）`);
		}
	};

	const peek = (): Token | undefined => tokens[pos];
	const consume = (): Token => tokens[pos++];

	function parseExpr(depth: number): FormulaNode {
		let left = parseTerm(depth);
		while (peek()?.type === "op" && (peek() as any).value in { "+": 1, "-": 1 }) {
			const op = (consume() as { type: "op"; value: "+" | "-" }).value;
			const right = parseTerm(depth + 1);
			bumpNode(depth + 1);
			left = { kind: "binary", op, left, right };
		}
		return left;
	}

	function parseTerm(depth: number): FormulaNode {
		let left = parseUnary(depth);
		while (peek()?.type === "op" && (peek() as any).value in { "*": 1, "/": 1 }) {
			const op = (consume() as { type: "op"; value: "*" | "/" }).value;
			const right = parseUnary(depth + 1);
			bumpNode(depth + 1);
			left = { kind: "binary", op, left, right };
		}
		return left;
	}

	function parseUnary(depth: number): FormulaNode {
		const tk = peek();
		if (tk?.type === "op" && (tk.value === "-" || tk.value === "+")) {
			consume();
			const arg = parseUnary(depth + 1);
			bumpNode(depth + 1);
			return { kind: "unary", op: tk.value, arg };
		}
		return parsePrimary(depth);
	}

	function parsePrimary(depth: number): FormulaNode {
		const tk = peek();
		if (!tk) {
			throw new FormulaValidationError("unexpected_eof", "公式语法不完整");
		}
		if (tk.type === "num") {
			consume();
			constantCount++;
			if (constantCount > FORMULA_MAX_CONSTANTS) {
				throw new FormulaValidationError("too_many_constants", `常量数量超出上限（最多 ${FORMULA_MAX_CONSTANTS} 个）`);
			}
			bumpNode(depth + 1);
			return { kind: "number", value: tk.value };
		}
		if (tk.type === "lparen") {
			consume();
			const inner = parseExpr(depth + 1);
			if (peek()?.type !== "rparen") {
				throw new FormulaValidationError("unclosed_paren", "缺少右括号 )");
			}
			consume();
			return inner;
		}
		if (tk.type === "ident") {
			consume();
			if (peek()?.type === "lparen") {
				const fnSpec = ALLOWED_FUNCTIONS.get(tk.value);
				if (!fnSpec) {
					throw new FormulaValidationError("unknown_function", `不支持的函数: ${tk.value}（仅允许 min/max/abs/clamp）`);
				}
				consume(); // lparen
				const args: FormulaNode[] = [];
				if (peek()?.type !== "rparen") {
					while (true) {
						args.push(parseExpr(depth + 1));
						if (peek()?.type === "comma") {
							consume();
							continue;
						}
						break;
					}
				}
				if (peek()?.type !== "rparen") {
					throw new FormulaValidationError("unclosed_call", `函数 ${tk.value} 缺少右括号 )`);
				}
				consume();
				if (args.length < fnSpec.minArgs || args.length > fnSpec.maxArgs) {
					throw new FormulaValidationError(
						"invalid_arity",
						`函数 ${tk.value} 参数个数错误（期望 ${fnSpec.minArgs}..${fnSpec.maxArgs} 个）`,
					);
				}
				bumpNode(depth + 1);
				return { kind: "call", fn: tk.value as "min" | "max" | "abs" | "clamp", args };
			}
			if (!allowedFields.has(tk.value)) {
				throw new FormulaValidationError("unknown_field", `字段不在当前榜单白名单中: ${tk.value}`);
			}
			referencedFields.add(tk.value);
			bumpNode(depth + 1);
			return { kind: "field", name: tk.value };
		}
		throw new FormulaValidationError("unexpected_token", `公式语法错误（位置 ${tk.pos}）`);
	}

	const ast = parseExpr(0);
	if (pos < tokens.length) {
		throw new FormulaValidationError("trailing_tokens", "公式末尾存在多余符号");
	}

	const computeAstDepth = (node: FormulaNode): number => {
		switch (node.kind) {
			case "number":
			case "field":
				return 1;
			case "unary":
				return 1 + computeAstDepth(node.arg);
			case "binary":
				return 1 + Math.max(computeAstDepth(node.left), computeAstDepth(node.right));
			case "call":
				return 1 + Math.max(0, ...node.args.map(computeAstDepth));
		}
	};
	const trueDepth = computeAstDepth(ast);
	if (trueDepth > FORMULA_MAX_DEPTH) {
		throw new FormulaValidationError("depth_exceeded", `公式嵌套深度超出上限（最多 ${FORMULA_MAX_DEPTH} 层）`);
	}

	const compiled: CompiledFormula = {
		source: trimmed,
		scope,
		ast,
		referencedFields: [...referencedFields],
		nodeCount,
		maxDepth: trueDepth,
		constantCount,
	};
	if (compileCache.size >= FORMULA_COMPILE_CACHE_MAX) {
		const oldest = compileCache.keys().next().value;
		if (oldest !== undefined) compileCache.delete(oldest);
	}
	compileCache.set(cacheKey, compiled);
	return compiled;
}

export type EvalFailureReason = "missing_field" | "division_by_zero" | "non_finite";

export function evaluateCompiledFormula(
	compiled: CompiledFormula,
	values: Record<string, number | null | undefined>,
): { value: number | null; reason: EvalFailureReason | null; missingField?: string } {
	const evalNode = (node: FormulaNode): { value: number | null; reason: EvalFailureReason | null; missingField?: string } => {
		switch (node.kind) {
			case "number":
				return { value: node.value, reason: null };
			case "field": {
				const raw = values[node.name];
				if (typeof raw !== "number" || !Number.isFinite(raw)) {
					return { value: null, reason: "missing_field", missingField: node.name };
				}
				return { value: raw, reason: null };
			}
			case "unary": {
				const r = evalNode(node.arg);
				if (r.value === null) return r;
				const v = node.op === "-" ? -r.value : r.value;
				return Number.isFinite(v) ? { value: v, reason: null } : { value: null, reason: "non_finite" };
			}
			case "binary": {
				const l = evalNode(node.left);
				if (l.value === null) return l;
				const r = evalNode(node.right);
				if (r.value === null) return r;
				let out: number;
				if (node.op === "+") out = l.value + r.value;
				else if (node.op === "-") out = l.value - r.value;
				else if (node.op === "*") out = l.value * r.value;
				else {
					if (r.value === 0) return { value: null, reason: "division_by_zero" };
					out = l.value / r.value;
				}
				if (!Number.isFinite(out) || Math.abs(out) > 1e15) {
					return { value: null, reason: "non_finite" };
				}
				return { value: out, reason: null };
			}
			case "call": {
				const argVals: number[] = [];
				for (const a of node.args) {
					const r = evalNode(a);
					if (r.value === null) return r;
					argVals.push(r.value);
				}
				let out: number;
				switch (node.fn) {
					case "abs":
						out = Math.abs(argVals[0]);
						break;
					case "min":
						out = Math.min(...argVals);
						break;
					case "max":
						out = Math.max(...argVals);
						break;
					case "clamp": {
						const [x, lo, hi] = argVals;
						if (lo > hi) return { value: null, reason: "non_finite" };
						out = Math.min(hi, Math.max(lo, x));
						break;
					}
					default:
						return { value: null, reason: "non_finite" };
				}
				return Number.isFinite(out) ? { value: out, reason: null } : { value: null, reason: "non_finite" };
			}
		}
	};

	const res = evalNode(compiled.ast);
	if (res.value === null) return res;
	return { value: Number(res.value.toFixed(6)), reason: null };
}

export function extractSingleRowFormulaValues(row: MarketBoardRow): Record<string, number | null> {
	return {
		price: row.price,
		spreadBps: row.spreadBps,
		priceChange5m: row.priceChange5m,
		priceChange15m: row.priceChange15m,
		priceChange1h: row.priceChange1h,
		priceChange24h: row.priceChange24h,
		quoteVolume24h: row.quoteVolume24h,
		amplitude24hPct: row.amplitude24hPct,
		rangePos24h: row.rangePos24h,
		fundingDailyPct: row.fundingDailyPct,
		fundingAnnualizedPct: row.fundingAnnualizedPct,
		basisBps: row.basisBps,
		openInterestUsd: row.openInterestUsd,
		oiChange15mPct: row.oiChange15mPct,
		listedDays: row.listedDays,
	};
}

export function extractCrossRowFormulaValues(row: CrossExchangeArbRow): Record<string, number | null> {
	return {
		dailyFundingSpreadPct: row.dailyFundingSpreadPct,
		annualizedSpreadPct: row.annualizedSpreadPct,
		entryPriceSpreadBps: row.entryPriceSpreadBps,
		maxPriceSpreadBps: row.maxPriceSpreadBps,
		estimatedRoundTripCostBps: row.estimatedRoundTripCostBps,
		breakEvenDays: row.breakEvenDays,
		minLegVolume24h: row.minLegVolume24h,
		arbScore: row.arbScore,
	};
}

export interface FormulaRankingInput {
	formulaMode: "field" | "weighted_template" | "expression";
	sortBy?: string;
	sortDir?: "asc" | "desc";
	weightedTemplateId?: string;
	expression?: string;
	missingPolicy?: "exclude" | "bottom";
}

export interface FormulaScoredRow<T> {
	row: T;
	symbol: string;
	candidateKey: string;
	score: number | null;
	excludedReason: string | null;
}

export interface FormulaEvaluationResult<T> {
	ranked: FormulaScoredRow<T>[];
	matchedCount: number;
	totalCandidates: number;
	excludedBreakdown: Record<string, number>;
	fieldCoverage: Record<string, { available: number; total: number; coveragePct: number }>;
	ruleSummary: string;
	astStats?: { nodeCount: number; maxDepth: number; constantCount: number; referencedFields: string[] };
}

/**
 * Evaluate a preset formula (field / ranked-percentile weighted template / safe AST expression)
 * over the EXACT same locked candidate universe used by both preview and live board rendering.
 */
export function evaluateFormulaOnUniverse<T>(
	items: ReadonlyArray<{ row: T; symbol: string; candidateKey: string; values: Record<string, number | null> }>,
	scope: "single" | "cross",
	config: FormulaRankingInput,
): FormulaEvaluationResult<T> {
	if (items.length > FORMULA_MAX_CANDIDATES) {
		throw new FormulaValidationError("universe_too_large", "候选数量超过计算上限，请缩小筛选范围");
	}
	const bounded = items;
	const total = bounded.length;
	const missingPolicy = config.missingPolicy === "bottom" ? "bottom" : "exclude";
	const dir = config.sortDir === "asc" ? 1 : -1;
	const excludedBreakdown: Record<string, number> = {};
	const bumpExclude = (reason: string) => {
		excludedBreakdown[reason] = (excludedBreakdown[reason] ?? 0) + 1;
	};

	const computeCoverage = (fields: readonly string[]) => {
		const cov: Record<string, { available: number; total: number; coveragePct: number }> = {};
		for (const f of fields) {
			let avail = 0;
			for (const it of bounded) {
				const v = it.values[f];
				if (typeof v === "number" && Number.isFinite(v)) avail++;
			}
			cov[f] = {
				available: avail,
				total,
				coveragePct: total > 0 ? Number(((avail / total) * 100).toFixed(1)) : 0,
			};
		}
		return cov;
	};

	if (config.formulaMode === "weighted_template") {
		const tpl = WEIGHTED_FORMULA_TEMPLATES.find((t) => t.id === config.weightedTemplateId && t.scope === scope);
		if (!tpl) {
			throw new FormulaValidationError("unknown_template", `未找到适用于当前榜单的加权模板: ${config.weightedTemplateId || ""}`);
		}
		const fields = tpl.factors.map((f) => f.field);
		const fieldCoverage = computeCoverage(fields);

		// Compute within-universe rank percentiles (0..100) for each factor over non-null values
		const pctMaps = new Map<string, Map<string, number>>();
		for (const factor of tpl.factors) {
			const valid = bounded
				.map((it) => ({ key: it.candidateKey, v: it.values[factor.field] }))
				.filter((x): x is { key: string; v: number } => typeof x.v === "number" && Number.isFinite(x.v));
			valid.sort((a, b) => (factor.higherIsBetter ? a.v - b.v : b.v - a.v));
			const map = new Map<string, number>();
			const denom = Math.max(1, valid.length - 1);
			for (let i = 0; i < valid.length; i++) {
				// Average ties for deterministic fairness
				let j = i;
				while (j + 1 < valid.length && valid[j + 1].v === valid[i].v) j++;
				const avgRank = (i + j) / 2;
				const pct = valid.length === 1 ? 50 : (avgRank / denom) * 100;
				for (let k = i; k <= j; k++) map.set(valid[k].key, pct);
				i = j;
			}
			pctMaps.set(factor.field, map);
		}

		const scored: FormulaScoredRow<T>[] = [];
		if (total < tpl.minSamples) {
			bumpExclude(`insufficient_samples(<${tpl.minSamples})`);
			for (const it of bounded) {
				scored.push({
					row: it.row,
					symbol: it.symbol,
					candidateKey: it.candidateKey,
					score: null,
					excludedReason: "insufficient_samples",
				});
			}
			return {
				ranked: missingPolicy === "bottom" ? scored : [],
				matchedCount: 0,
				totalCandidates: total,
				excludedBreakdown,
				fieldCoverage,
				ruleSummary: `${tpl.label}（最少样本 ${tpl.minSamples}，当前 ${total}）`,
			};
		}

		for (const it of bounded) {
			let missingField: string | null = null;
			let acc = 0;
			let weightSum = 0;
			for (const factor of tpl.factors) {
				const pct = pctMaps.get(factor.field)?.get(it.candidateKey);
				if (pct === undefined) {
					missingField = factor.field;
					break;
				}
				acc += pct * factor.weight;
				weightSum += factor.weight;
			}
			if (missingField || weightSum <= 0) {
				const r = `missing_field:${missingField || "unknown"}`;
				bumpExclude(r);
				scored.push({ row: it.row, symbol: it.symbol, candidateKey: it.candidateKey, score: null, excludedReason: r });
			} else {
				scored.push({
					row: it.row,
					symbol: it.symbol,
					candidateKey: it.candidateKey,
					score: Number((acc / weightSum).toFixed(2)),
					excludedReason: null,
				});
			}
		}

		const matched = scored.filter((s) => s.score !== null);
		const missing = scored.filter((s) => s.score === null);
		matched.sort((a, b) => (a.score! - b.score!) * dir || a.symbol.localeCompare(b.symbol));
		return {
			ranked: missingPolicy === "bottom" ? [...matched, ...missing] : matched,
			matchedCount: matched.length,
			totalCandidates: total,
			excludedBreakdown,
			fieldCoverage,
			ruleSummary: `${tpl.label}（${tpl.factors.map((f) => `${f.field}:${Math.round(f.weight * 100)}%`).join(" + ")}）`,
		};
	}

	if (config.formulaMode === "expression") {
		const compiled = compileFormulaExpression(config.expression || "", scope);
		const fieldCoverage = computeCoverage(compiled.referencedFields);
		const scored: FormulaScoredRow<T>[] = [];
		for (const it of bounded) {
			const res = evaluateCompiledFormula(compiled, it.values);
			if (res.value === null) {
				const r = res.missingField ? `missing_field:${res.missingField}` : (res.reason || "non_finite");
				bumpExclude(r);
				scored.push({ row: it.row, symbol: it.symbol, candidateKey: it.candidateKey, score: null, excludedReason: r });
			} else {
				scored.push({ row: it.row, symbol: it.symbol, candidateKey: it.candidateKey, score: res.value, excludedReason: null });
			}
		}
		const matched = scored.filter((s) => s.score !== null);
		const missing = scored.filter((s) => s.score === null);
		matched.sort((a, b) => (a.score! - b.score!) * dir || a.symbol.localeCompare(b.symbol));
		return {
			ranked: missingPolicy === "bottom" ? [...matched, ...missing] : matched,
			matchedCount: matched.length,
			totalCandidates: total,
			excludedBreakdown,
			fieldCoverage,
			ruleSummary: `表达式排序（${dir < 0 ? "降序" : "升序"}）：${compiled.source}`,
			astStats: {
				nodeCount: compiled.nodeCount,
				maxDepth: compiled.maxDepth,
				constantCount: compiled.constantCount,
				referencedFields: compiled.referencedFields,
			},
		};
	}

	// Default mode: single-field sort
	const defaultField = scope === "cross" ? "annualizedSpreadPct" : "priceChange24h";
	const allowed = scope === "cross" ? CROSS_FIELD_SET : SINGLE_FIELD_SET;
	const field = config.sortBy && allowed.has(config.sortBy) ? config.sortBy : defaultField;
	const fieldCoverage = computeCoverage([field]);
	const scored: FormulaScoredRow<T>[] = [];
	for (const it of bounded) {
		const v = it.values[field];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			bumpExclude(`missing_field:${field}`);
			scored.push({ row: it.row, symbol: it.symbol, candidateKey: it.candidateKey, score: null, excludedReason: `missing_field:${field}` });
		} else {
			scored.push({ row: it.row, symbol: it.symbol, candidateKey: it.candidateKey, score: v, excludedReason: null });
		}
	}
	const matched = scored.filter((s) => s.score !== null);
	const missing = scored.filter((s) => s.score === null);
	matched.sort((a, b) => (a.score! - b.score!) * dir || a.symbol.localeCompare(b.symbol));
	return {
		ranked: missingPolicy === "bottom" ? [...matched, ...missing] : matched,
		matchedCount: matched.length,
		totalCandidates: total,
		excludedBreakdown,
		fieldCoverage,
		ruleSummary: `字段排序：${field}（${dir < 0 ? "降序" : "升序"}）`,
	};
}

export function clearFormulaCompileCache(): void {
	compileCache.clear();
}
