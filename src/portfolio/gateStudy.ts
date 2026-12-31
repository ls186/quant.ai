import { candleOpenTimeMs } from "../utils/candleTiming";

// Both latest (forming) and just-closed bars are valid, provided the sequence is contiguous.
export function alignedPreviewOpen(rows: unknown[], asOf: number, step: number): number | undefined {
	const last = candleOpenTimeMs(rows.at(-1));
	if (!last || last%step || !Number.isSafeInteger(asOf) || last>asOf || asOf-last>=2*step) return;
	if (rows.every((row,i)=>candleOpenTimeMs(row) === last-(rows.length-1-i)*step)) return last;
}

// Research only. Never included in the model's facts or used for admission.
type Regime = { regime: "trend" | "chop" | "volatile"; score: number };
type WindowResult = "strong" | "degraded" | "wait";
export interface GateDiagnostics {
	adx?: {
		asOf: number;
		lastOpen: number;
		bars: number;
		basis: "latest";
		dx14: number;
		wilder14: number;
		live: Regime;
		wilder: Regime;
	} | null;
	macd?: {
		asOf: number;
		absolute: number;
		bandOpen: number;
		confirmedThrough: number;
		reference: number;
		relativePct: number;
		live: WindowResult;
		normalized: WindowResult;
	} | null;
}

// Record actual preview decisions separately from experimental indicator results.
export interface GateObservation {
	symbol: string;
	side: "long" | "short";
	entry: number;
	range: [number, number];
	reason: string | null;
	diagnostics: GateDiagnostics;
}
