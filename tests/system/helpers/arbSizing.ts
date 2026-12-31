import type { ExecutionPlanRequest, ServerSizingReader } from "../../../src/arbExec/executionSizing";
import type { SizingAlignInput, VenueContractSpec } from "../../../src/services/arbPaper/sizingAligner";
import type { ArbAccountProofInput } from "../../../src/arbExec/types";

export function makeSpec(overrides: Partial<VenueContractSpec> = {}): VenueContractSpec {
	return {
		exchange: "binance",
		baseAsset: "SOL",
		quoteAsset: "USDT",
		linear: true,
		contractId: "SOLUSDT",
		nativeUnit: "base",
		contractSize: "1",
		underlyingScale: "1",
		qtyStep: "1",
		minQty: "1",
		maxQty: "10000",
		minNotionalUsdt: "5",
		priceTick: "0.01",
		ruleVersion: "r1",
		status: "TRADING",
		takerFeeBps: 5,
		maintenanceMarginRate: 0.005,
		maxLeverage: 20,
		riskTierLimitUsdt: 100_000,
		availableBalanceUsdt: 5_000,
		unsettledFundingUsdt: 0,
		leverage: 5,
		...overrides,
	};
}

export function makeSizingInput(nowMs: number, targetNotional = "200"): SizingAlignInput {
	return {
		economicSymbol: "SOL",
		longSpec: makeSpec({ exchange: "binance", contractId: "SOLUSDT", qtyStep: "1", minQty: "1" }),
		shortSpec: makeSpec({ exchange: "okx", contractId: "SOL-USDT-SWAP", nativeUnit: "contract", contractSize: "1", qtyStep: "1", minQty: "1" }),
		longAsks: [{ price: "100", qty: "500", qtyUnit: "base" }],
		shortBids: [{ price: "100.1", qty: "500", qtyUnit: "base" }],
		targetNotionalUsdt: targetNotional,
		slippageBps: 20,
		observedAt: nowMs,
	};
}

export function makeValidTestnetProof(exchange: "binance" | "okx" | "gate", nowMs: number, overrides: Partial<ArbAccountProofInput> = {}): ArbAccountProofInput {
	const endpoints = {
		binance: "https://demo-fapi.binance.com",
		okx: "https://www.okx.com",
		gate: "https://fx-api-testnet.gateio.ws",
	};
	return {
		exchange,
		network: "testnet",
		accountAlias: `${exchange}-arb-test`,
		keyFingerprint: `fp_${exchange}_isolated_abcdef123456`,
		tradingUid: `uid_${exchange}_sub_99`,
		mainUid: `uid_${exchange}_main_01`,
		marginDomain: `margin_${exchange}_sub_99`,
		endpointUrl: endpoints[exchange],
		isSimulatedHeader: exchange === "okx",
		permissions: {
			futuresTrade: true,
			readOnly: false,
			enableWithdrawals: false,
			enableInternalTransfer: false,
		},
		positionMode: "hedge",
		marginMode: "cross",
		sharesCollateralWithMain: false,
		proofSource: "testnet_endpoint_check",
		credentialGeneration: 1,
		verifiedAt: nowMs,
		...overrides,
	};
}

export const planRequest = (economicSymbol = "SOL", targetNotionalUsdt = "210"): ExecutionPlanRequest => ({
	economicSymbol, longExchange: "binance", shortExchange: "okx", targetNotionalUsdt,
});

export function mockSizingReader(
	now: () => number, make: (now: number, target: string) => SizingAlignInput,
): ServerSizingReader {
	return async ({ request, long, short }) => {
		const ts = now();
		const input = make(ts, String(request.targetNotionalUsdt));
		input.economicSymbol = request.economicSymbol;
		input.longSpec = { ...input.longSpec, baseAsset: request.economicSymbol, contractId: `${request.economicSymbol}USDT` };
		input.shortSpec = { ...input.shortSpec, baseAsset: request.economicSymbol, contractId: `${request.economicSymbol}-USDT-SWAP` };
		input.longMarkPrice = 100;
		input.shortMarkPrice = 100.1;
		const times = { bookAt: ts, balanceAt: ts, rulesAt: ts };
		return { input, long: { ...long, ...times }, short: { ...short, ...times } };
	};
}
