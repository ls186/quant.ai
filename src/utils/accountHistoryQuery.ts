export type AccountHistoryBucket = "raw" | "minute" | "hour" | "day";

export interface AccountHistoryQueryInput {
	start?: string;
	end?: string;
	bucket?: string;
	limit?: string;
}

export interface AccountHistoryQuery {
	start?: string;
	end?: string;
	bucket: AccountHistoryBucket;
	limit: number;
}

export interface AccountHistoryRow {
	timestamp: string;
	totalValue: number;
	unrealizedPnl: number | null;
	returnPercent: number;
}

export interface AggregatedAccountHistoryPoint extends AccountHistoryRow {
	openValue: number;
	closeValue: number;
	minValue: number;
	maxValue: number;
}

export type AccountHistoryPoint =
	| AccountHistoryRow
	| AggregatedAccountHistoryPoint;

const BUCKETS = new Set<AccountHistoryBucket>(["raw", "minute", "hour", "day"]);

function parseTimestamp(
	value: string | undefined,
	label: string,
): string | undefined {
	const normalized = String(value || "").trim();
	if (!normalized) return undefined;
	if (!Number.isFinite(Date.parse(normalized)))
		throw new Error(`${label}不是有效时间`);
	return new Date(normalized).toISOString();
}

export function parseAccountHistoryQuery(
	input: AccountHistoryQueryInput,
): AccountHistoryQuery {
	const bucket = String(input.bucket || "raw") as AccountHistoryBucket;
	if (!BUCKETS.has(bucket)) {
		throw new Error("bucket 仅支持 raw、minute、hour、day");
	}
	const start = parseTimestamp(input.start, "开始时间");
	const end = parseTimestamp(input.end, "结束时间");
	if (start && end && Date.parse(start) > Date.parse(end)) {
		throw new Error("开始时间不得晚于结束时间");
	}
	if (bucket !== "raw" && (!start || !end)) {
		throw new Error("聚合查询必须提供时间范围");
	}
	const parsedLimit = Number.parseInt(String(input.limit || ""), 10);
	const limit = Number.isFinite(parsedLimit)
		? Math.max(1, Math.min(5000, parsedLimit))
		: 2000;
	return { start, end, bucket, limit };
}

export function buildAccountHistoryWhere(query: AccountHistoryQuery): {
	where: string;
	args: string[];
} {
	const conditions: string[] = [];
	const args: string[] = [];
	if (query.start) {
		conditions.push("julianday(timestamp) >= julianday(?)");
		args.push(query.start);
	}
	if (query.end) {
		conditions.push("julianday(timestamp) <= julianday(?)");
		args.push(query.end);
	}
	return {
		where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
		args,
	};
}

const SHANGHAI_BUCKET_FMT: Record<Exclude<AccountHistoryBucket, "raw">, Intl.DateTimeFormat> = {
	day: new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}),
	hour: new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		hourCycle: "h23",
	}),
	minute: new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}),
};

function bucketKey(
	timestamp: string,
	bucket: Exclude<AccountHistoryBucket, "raw">,
): string {
	const parts = SHANGHAI_BUCKET_FMT[bucket].formatToParts(new Date(timestamp));
	let year = "";
	let month = "";
	let day = "";
	let hour = "";
	let minute = "";
	for (const part of parts) {
		if (part.type === "year") year = part.value;
		else if (part.type === "month") month = part.value;
		else if (part.type === "day") day = part.value;
		else if (part.type === "hour") hour = part.value;
		else if (part.type === "minute") minute = part.value;
	}
	return [year, month, day, hour, minute].filter(Boolean).join("-");
}

export function aggregateAccountHistory(
	rows: AccountHistoryRow[],
	bucket: AccountHistoryBucket,
): AccountHistoryPoint[] {
	const sorted = [...rows].sort(
		(a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
	);
	if (bucket === "raw") return sorted;
	const groups = new Map<string, AccountHistoryRow[]>();
	for (const row of sorted) {
		const key = bucketKey(row.timestamp, bucket);
		const group = groups.get(key) || [];
		group.push(row);
		groups.set(key, group);
	}
	return Array.from(groups.values()).map((group) => {
		const first = group[0];
		const last = group[group.length - 1];
		const values = group.map((row) => row.totalValue);
		return {
			timestamp: last.timestamp,
			openValue: first.totalValue,
			closeValue: last.totalValue,
			minValue: Math.min(...values),
			maxValue: Math.max(...values),
			totalValue: last.totalValue,
			unrealizedPnl: last.unrealizedPnl,
			returnPercent: last.returnPercent,
		};
	});
}

export function limitAccountHistoryPoints(
	points: AccountHistoryPoint[],
	limit: number,
): AccountHistoryPoint[] {
	const safeLimit = Math.max(1, Math.floor(limit));
	return points.length > safeLimit ? points.slice(-safeLimit) : points;
}
