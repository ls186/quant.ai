// The public OKX poller tries its secondary endpoint only after a transport failure.
export const primaryOkxTickers =
	"https://www.okx.com/api/v5/market/tickers?instType=SWAP";
const secondaryOkxTickers =
	"https://okx.com/api/v5/market/tickers?instType=SWAP";
export function observerRequestAllowed(
	venue: string,
	allowed: readonly string[],
	url: string,
	method: string,
	attempts: readonly {
		status: number;
		transportFailure?: boolean;
		primaryTicker?: boolean;
	}[],
	cooling: boolean,
) {
	if (attempts.some((a) => [403, 418, 429, 451].includes(a.status)))
		return false;
	if (method !== "GET" || cooling || attempts.length >= 3) return false;
	if (allowed.includes(url)) return true;
	const prev = attempts.at(-1);
	return (
		venue === "okx" &&
		url === secondaryOkxTickers &&
		prev?.primaryTicker === true &&
		prev.status === 0 &&
		prev.transportFailure === true
	);
}
