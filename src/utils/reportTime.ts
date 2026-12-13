const DAY_MS = 86_400_000;
const CHINA_OFFSET_MS = 8 * 3_600_000;

export function chinaDateText(now = Date.now()): string {
  return new Date(now + CHINA_OFFSET_MS).toISOString().slice(0, 10);
}

/** Calendar calculations use UTC accessors on the shifted China calendar, never host TZ. */
export function chinaReportRange(dateText: string, period: "day" | "week") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) throw new Error("日期无效");
  const calendar = new Date(`${dateText}T00:00:00Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== dateText) {
    throw new Error("日期无效");
  }
  const mondayOffset = period === "week" ? (calendar.getUTCDay() + 6) % 7 : 0;
  const start = calendar.getTime() - mondayOffset * DAY_MS - CHINA_OFFSET_MS;
  return { startIso: new Date(start).toISOString(), endIso: new Date(start + (period === "week" ? 7 : 1) * DAY_MS).toISOString() };
}
