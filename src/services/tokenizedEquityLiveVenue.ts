export type TokenizedEquityLiveOrderRequest = {
	symbol: string;
	side: "buy" | "sell";
	quantity?: number;
	amountUsdt?: number;
	venue: string;
	manualConfirmationId?: string;
};

export type TokenizedEquityLiveOrderResult = {
	success: false;
	dryRun: true;
	message: string;
	requiredGates: string[];
	request: TokenizedEquityLiveOrderRequest;
};

export interface TokenizedEquityLiveVenue {
	readonly name: string;
	placeOrderDryRun(
		request: TokenizedEquityLiveOrderRequest,
	): Promise<TokenizedEquityLiveOrderResult>;
}

export class DryRunTokenizedEquityLiveVenue
	implements TokenizedEquityLiveVenue
{
	readonly name = "dry-run";

	async placeOrderDryRun(
		request: TokenizedEquityLiveOrderRequest,
	): Promise<TokenizedEquityLiveOrderResult> {
		return {
			success: false,
			dryRun: true,
			message: "代币化股票真实下单未实现；当前仅提供技术预研 dry-run 边界。",
			requiredGates: [
				"TOKENIZED_EQUITY_LIVE_ENABLED=true",
				"地域/资格/KYC 确认",
				"独立 CEX API token",
				"人工确认",
				"每日限额",
			],
			request,
		};
	}
}

export function createTokenizedEquityLiveVenue(): TokenizedEquityLiveVenue {
	return new DryRunTokenizedEquityLiveVenue();
}
