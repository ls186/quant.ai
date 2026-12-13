export interface PaperPerformanceTrade {
	id?: number;
	timestamp: string;
	symbol: string;
	side: "long" | "short";
	type: "open" | "close";
	strategy?: string;
	route?: string;
	grade?: string;
	pnl?: number;
	fee?: number;
	metadata?: Record<string, unknown>;
}

export interface PaperCloseTradePnl {
	source: PaperPerformanceTrade;
	grossPnl: number;
	realizedPnl: number;
	openFee: number;
	closeFee: number;
	fundingFee: number;
	netPnl: number;
	feeCompleteness: boolean;
}

export interface ScalpPaperSignalSample {
	signalKey: string;
	signalId?: string;
	timestamp: string;
	symbol: string;
	side: "long" | "short";
	strategyFamily: string;
	regime: string;
	grade: string;
	accountRows: number;
	grossPnl: number;
	realizedPnl: number;
	openFee: number;
	closeFee: number;
	fundingFee: number;
	totalFees: number;
	netPnl: number;
	feeCompleteness: boolean;
	marketDataComplete: boolean;
	won: boolean;
}

export interface PaperTradingPerformanceBucket {
	key: string;
	closeTrades: number;
	wins: number;
	losses: number;
	winRate: number;
	netPnl: number;
	profitFactor: number | null;
}

export interface PaperTradingPerformance {
	closeTrades: number;
	wins: number;
	losses: number;
	winRate: number;
	grossPnl: number;
	realizedPnl: number;
	openFees: number;
	closeFees: number;
	fundingFees: number;
	totalFees: number;
	netPnl: number;
	profitFactor: number | null;
	completeFeeTrades: number;
	feeCompletenessRate: number;
	byStrategy: PaperTradingPerformanceBucket[];
	bySymbol: PaperTradingPerformanceBucket[];
	bySide: PaperTradingPerformanceBucket[];
	byRiskProfile: PaperTradingPerformanceBucket[];
	reconciliation: {
		available: boolean;
		accountDelta: number;
		difference: number;
	};
}

export interface PaperTradingPerformanceInput {
	trades: PaperPerformanceTrade[];
	balance: number;
	initialBalance: number;
	openPositions: number;
}

function finite(value: unknown): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function normalizedSymbol(symbol: string): string {
	return String(symbol || "unknown")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT$/, "");
}

export function calculatePaperCloseTradePnl(
	trade: PaperPerformanceTrade,
): PaperCloseTradePnl {
	const metadata = trade.metadata || {};
	const realizedPnl = finite(trade.pnl);
	const closeFee = finite(trade.fee);
	const hasOpenFee =
		metadata.openFee !== undefined && Number.isFinite(Number(metadata.openFee));
	const openFee = finite(metadata.openFee);
	const fundingFee = finite(metadata.fundingFee);
	return {
		source: trade,
		grossPnl: realizedPnl + closeFee,
		realizedPnl,
		openFee,
		closeFee,
		fundingFee,
		netPnl: realizedPnl - openFee - fundingFee,
		feeCompleteness: hasOpenFee,
	};
}

function metadataObject(
	metadata: Record<string, unknown>,
	key: string,
): Record<string, unknown> | undefined {
	const value = metadata[key];
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function sampleMetadataText(trade: PaperPerformanceTrade, key: string): string {
	const metadata = trade.metadata || {};
	const details = metadataObject(metadata, "details");
	const scalpQuant = metadataObject(metadata, "_scalpQuant");
	return String(metadata[key] ?? details?.[key] ?? scalpQuant?.[key] ?? "")
		.trim()
		.toLowerCase();
}

function legacySignalKey(trade: PaperPerformanceTrade): string {
	const timestamp = Date.parse(trade.timestamp);
	const minute = Number.isFinite(timestamp)
		? Math.floor(timestamp / 60_000)
		: trade.timestamp.slice(0, 16);
	return [
		"legacy",
		normalizedSymbol(trade.symbol),
		trade.side,
		trade.route || "",
		sampleMetadataText(trade, "strategyFamily"),
		minute,
	].join("|");
}

export function buildScalpPaperSignalSamples(
	trades: PaperPerformanceTrade[],
): ScalpPaperSignalSample[] {
	const groups = new Map<string, PaperPerformanceTrade[]>();
	for (const trade of trades) {
		if (trade.type !== "close") continue;
		const signalId = String(trade.metadata?.signalId || "").trim();
		const signalKey = signalId ? `signal:${signalId}` : legacySignalKey(trade);
		const group = groups.get(signalKey) || [];
		group.push(trade);
		groups.set(signalKey, group);
	}
	return Array.from(groups.entries())
		.map(([signalKey, group]) => {
			const ordered = [...group].sort((a, b) =>
				b.timestamp.localeCompare(a.timestamp),
			);
			const representative = ordered[0] as PaperPerformanceTrade;
			const rows = ordered.map(calculatePaperCloseTradePnl);
			const signalId = String(representative.metadata?.signalId || "").trim();
			const openFee = rows.reduce((sum, row) => sum + row.openFee, 0);
			const closeFee = rows.reduce((sum, row) => sum + row.closeFee, 0);
			const fundingFee = rows.reduce((sum, row) => sum + row.fundingFee, 0);
			const netPnl = rows.reduce((sum, row) => sum + row.netPnl, 0);
			const sample: ScalpPaperSignalSample = {
				signalKey,
				...(signalId ? { signalId } : {}),
				timestamp: representative.timestamp,
				symbol: representative.symbol,
				side: representative.side,
				strategyFamily:
					sampleMetadataText(representative, "strategyFamily") || "unknown",
				regime: sampleMetadataText(representative, "regime") || "unknown",
				grade: String(
					representative.grade || representative.metadata?.grade || "unknown",
				).toUpperCase(),
				accountRows: rows.length,
				grossPnl: rows.reduce((sum, row) => sum + row.grossPnl, 0),
				realizedPnl: rows.reduce((sum, row) => sum + row.realizedPnl, 0),
				openFee,
				closeFee,
				fundingFee,
				totalFees: openFee + closeFee + fundingFee,
				netPnl,
				feeCompleteness: rows.every((row) => row.feeCompleteness),
				marketDataComplete: ordered.every(
					(trade) => trade.metadata?.marketDataComplete === true,
				),
				won: netPnl > 0,
			};
			return sample;
		})
		.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function profitFactor(grossProfit: number, grossLoss: number): number | null {
	if (grossLoss > 0) return grossProfit / grossLoss;
	return null;
}

function buildBuckets(
	items: PaperCloseTradePnl[],
	keyForItem: (item: PaperCloseTradePnl) => string,
): PaperTradingPerformanceBucket[] {
	const buckets = new Map<
		string,
		{
			closeTrades: number;
			wins: number;
			losses: number;
			netPnl: number;
			grossProfit: number;
			grossLoss: number;
		}
	>();
	for (const item of items) {
		const key = keyForItem(item) || "unknown";
		const bucket = buckets.get(key) || {
			closeTrades: 0,
			wins: 0,
			losses: 0,
			netPnl: 0,
			grossProfit: 0,
			grossLoss: 0,
		};
		bucket.closeTrades += 1;
		bucket.netPnl += item.netPnl;
		if (item.netPnl > 0) {
			bucket.wins += 1;
			bucket.grossProfit += item.netPnl;
		} else if (item.netPnl < 0) {
			bucket.losses += 1;
			bucket.grossLoss += Math.abs(item.netPnl);
		}
		buckets.set(key, bucket);
	}
	return Array.from(buckets.entries())
		.map(([key, bucket]) => ({
			key,
			closeTrades: bucket.closeTrades,
			wins: bucket.wins,
			losses: bucket.losses,
			winRate: bucket.closeTrades > 0 ? bucket.wins / bucket.closeTrades : 0,
			netPnl: bucket.netPnl,
			profitFactor: profitFactor(bucket.grossProfit, bucket.grossLoss),
		}))
		.sort(
			(a, b) => b.closeTrades - a.closeTrades || a.key.localeCompare(b.key),
		);
}

export function buildPaperTradingPerformance(
	input: PaperTradingPerformanceInput,
): PaperTradingPerformance {
	const closeTrades = input.trades
		.filter((trade) => trade.type === "close")
		.map(calculatePaperCloseTradePnl);
	let wins = 0;
	let losses = 0;
	let grossPnl = 0;
	let realizedPnl = 0;
	let openFees = 0;
	let closeFees = 0;
	let fundingFees = 0;
	let netPnl = 0;
	let completeFeeTrades = 0;
	let grossProfit = 0;
	let grossLoss = 0;
	for (const trade of closeTrades) {
		grossPnl += trade.grossPnl;
		realizedPnl += trade.realizedPnl;
		openFees += trade.openFee;
		closeFees += trade.closeFee;
		fundingFees += trade.fundingFee;
		netPnl += trade.netPnl;
		if (trade.feeCompleteness) completeFeeTrades += 1;
		if (trade.netPnl > 0) {
			wins += 1;
			grossProfit += trade.netPnl;
		} else if (trade.netPnl < 0) {
			losses += 1;
			grossLoss += Math.abs(trade.netPnl);
		}
	}
	const accountDelta = finite(input.balance) - finite(input.initialBalance);
	const feeComplete = completeFeeTrades === closeTrades.length;
	return {
		closeTrades: closeTrades.length,
		wins,
		losses,
		winRate: closeTrades.length > 0 ? wins / closeTrades.length : 0,
		grossPnl,
		realizedPnl,
		openFees,
		closeFees,
		fundingFees,
		totalFees: openFees + closeFees + fundingFees,
		netPnl,
		profitFactor: profitFactor(grossProfit, grossLoss),
		completeFeeTrades,
		feeCompletenessRate:
			closeTrades.length > 0 ? completeFeeTrades / closeTrades.length : 1,
		byStrategy: buildBuckets(
			closeTrades,
			(trade) => trade.source.strategy || "balanced",
		),
		bySymbol: buildBuckets(closeTrades, (trade) =>
			normalizedSymbol(trade.source.symbol),
		),
		bySide: buildBuckets(closeTrades, (trade) => trade.source.side),
		byRiskProfile: buildBuckets(closeTrades, (trade) =>
			String(trade.source.metadata?.riskProfile || "unknown"),
		),
		reconciliation: {
			available: feeComplete && input.openPositions === 0,
			accountDelta,
			difference: accountDelta - netPnl,
		},
	};
}
