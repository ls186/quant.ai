/** Dashboard login lifetime. Invalid values fall back to 24 hours. */
export function getAuthTokenTtlMs(
	value = process.env.AUTH_TOKEN_TTL_HOURS,
): number {
	const hours = Number(value);
	// Keep sessions finite: accept 1 minute through 30 days, including fractions.
	const valid = Number.isFinite(hours) && hours >= 1 / 60 && hours <= 720;
	return Math.round((valid ? hours : 24) * 60 * 60 * 1000);
}
