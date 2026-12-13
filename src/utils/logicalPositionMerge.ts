export interface MergeableLogicalOpenPosition {
	positionUid: string;
	quantity: number;
	entryPrice: number;
}

export interface MergedLogicalOpenPosition {
	positionUid: string;
	quantity: number;
	entryPrice: number;
	merged: boolean;
	previousQuantity: number;
	fillQuantity: number;
}

function toPositiveNumber(value: unknown): number {
	const num = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(num) && num > 0 ? num : 0;
}

export function buildMergedLogicalOpenPosition(params: {
	existing?: MergeableLogicalOpenPosition | null;
	fallbackPositionUid: string;
	fillQuantity: number;
	fillPrice: number;
}): MergedLogicalOpenPosition {
	const fillQuantity = toPositiveNumber(params.fillQuantity);
	const fillPrice = toPositiveNumber(params.fillPrice);
	const existingQuantity = toPositiveNumber(params.existing?.quantity);
	const existingEntryPrice = toPositiveNumber(params.existing?.entryPrice);
	const hasExisting = Boolean(
		params.existing?.positionUid && existingQuantity > 0,
	);
	const quantity = hasExisting ? existingQuantity + fillQuantity : fillQuantity;
	const weightedEntryPrice =
		hasExisting && quantity > 0 && existingEntryPrice > 0 && fillPrice > 0
			? (existingQuantity * existingEntryPrice + fillQuantity * fillPrice) /
				quantity
			: fillPrice || existingEntryPrice;

	return {
		positionUid: hasExisting
			? String(params.existing?.positionUid)
			: params.fallbackPositionUid,
		quantity,
		entryPrice: weightedEntryPrice,
		merged: hasExisting,
		previousQuantity: existingQuantity,
		fillQuantity,
	};
}
