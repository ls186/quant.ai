"""Read-only export and paired evaluation of the news shadow policy."""
import argparse
import bisect
import csv
import json
import math
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path


def utc_seconds(value):
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("timestamps require an explicit UTC offset")
    return dt.timestamp()


def utc_iso(value):
    return datetime.fromtimestamp(utc_seconds(value), timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        yield from csv.DictReader(stream)


def prices_by_symbol(path):
    series = defaultdict(dict)
    for row in read_csv(path):
        key = (row["environment"], row["symbol"].upper())
        timestamp = utc_seconds(row["timestamp"])
        price = float(row["price"])
        if not math.isfinite(price) or price <= 0 or timestamp in series[key]:
            raise ValueError("prices must be positive, finite, and unique by environment/symbol/time")
        series[key][timestamp] = price
    return {key: (sorted(values), values) for key, values in series.items()}


def quote(prices, key, timestamp, tolerance):
    times, index = prices.get(key, ([], {}))
    at = bisect.bisect_left(times, timestamp)
    if at < len(times) and times[at] <= timestamp + tolerance:
        return index[times[at]]
    return None


def event_returns(observations, prices, benchmark, tolerance):
    seen = set()
    samples = []
    for row in observations:
        for event in row["events"]:
            key = (row["environment"], row["symbol"], event["id"])
            if key in seen or row["symbol"] == benchmark:
                continue
            seen.add(key)
            start = utc_seconds(event["availableAt"])
            asset = key[:2]
            market = (row["environment"], benchmark)
            first = quote(prices, asset, start, tolerance)
            market_first = quote(prices, market, start, tolerance)
            for minutes in [15, 60, 240]:
                end = start + minutes * 60
                last = quote(prices, asset, end, tolerance)
                market_last = quote(prices, market, end, tolerance)
                change = None if None in (first, market_first, last, market_last) else last / first - market_last / market_first
                samples.append({
                    "environment": key[0], "symbol": key[1], "event_id": key[2],
                    "category": event["category"], "available_at": event["availableAt"],
                    "minutes": minutes, "market_adjusted_return": change,
                })
    return samples


def paired_outcomes(observations, pnl_rows, reduction_factor):
    opening = {row["id"]: row for row in observations if row["phase"] == "execution" and row["baseline_action"] in {"open", "add"}}
    matched = set()
    outcomes = defaultdict(list)
    for row in pnl_rows:
        identifier = row["observation_id"]
        if identifier not in opening:
            continue
        if identifier in matched:
            raise ValueError("each observation can have only one aggregated outcome")
        matched.add(identifier)
        observation = opening[identifier]
        pnl = float(row["net_pnl_usdt"])
        if not math.isfinite(pnl):
            raise ValueError("net PnL must be finite")
        closed_at = utc_seconds(row["closed_at"])
        if closed_at < utc_seconds(observation["observed_at"]):
            raise ValueError("outcome must close after observation")
        recommendation = observation["recommendation"]
        factor = {"hold_new_risk": 0, "reduce_new_risk": reduction_factor}.get(recommendation, 1)
        outcomes[(observation["environment"], observation["origin"])].append((closed_at, pnl, pnl * factor))
    report = []
    for (environment, origin), pairs in sorted(outcomes.items()):
        pairs.sort()
        base = sum(pair[1] for pair in pairs)
        policy = sum(pair[2] for pair in pairs)
        report.append({
            "environment": environment, "origin": origin, "matched": len(pairs),
            "baseline_net_pnl": base, "estimated_news_net_pnl": policy, "difference": policy - base,
            "avoided_losses": sum(max(0, policy - base) for _, base, policy in pairs),
            "foregone_profit": sum(max(0, base - policy) for _, base, policy in pairs),
            "worst_baseline_outcome": min(pair[1] for pair in pairs),
            "worst_news_outcome": min(pair[2] for pair in pairs),
        })
    return {"eligible_observations": len(opening), "matched_observations": len(matched), "groups": report}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--since", type=utc_iso, required=True)
    parser.add_argument("--until", type=utc_iso, required=True)
    parser.add_argument("--environment")
    parser.add_argument("--prices", type=Path)
    parser.add_argument("--benchmark", default="BTC")
    parser.add_argument("--quote-tolerance", type=int, default=60)
    parser.add_argument("--pnl", type=Path)
    parser.add_argument("--reduction-factor", type=float, default=0.5)
    args = parser.parse_args()
    if args.since >= args.until or not 0 <= args.reduction_factor <= 1 or not 0 <= args.quote_tolerance <= 60:
        parser.error("require a nonempty time window, reduction factor in [0,1] and quote tolerance in [0,60]")
    with sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.execute("PRAGMA query_only=ON")
        db.row_factory = sqlite3.Row
        rows = db.execute(
            """SELECT o.*, e.payload, c.first_available_at FROM news_insight_decision_observations o
               LEFT JOIN news_insight_observation_events oe ON oe.observation_id = o.id
               LEFT JOIN news_insight_run_events e ON e.run_id = oe.run_id AND e.event_id = oe.event_id
               LEFT JOIN news_insight_event_catalog c ON c.event_id = oe.event_id
               WHERE o.observed_at >= ? AND o.observed_at < ? AND (? IS NULL OR o.environment = ?)
               ORDER BY o.observed_at, o.id""",
            (args.since, args.until, args.environment, args.environment),
        )
        observations = {}
        for row in rows:
            item = observations.get(row["id"])
            if item is None:
                item = dict(row)
                item.pop("payload")
                item.pop("first_available_at")
                item["events"] = []
                observations[row["id"]] = item
            if row["payload"]:
                event = json.loads(row["payload"])
                event["availableAt"] = row["first_available_at"]
                item["events"].append(event)
    rows = list(observations.values())
    result = {
        "window": [args.since, args.until],
        "count_by_recommendation": dict(Counter(row["recommendation"] for row in rows)),
        "independent_events": len({event["id"] for row in rows for event in row["events"]}),
        "observations": rows,
    }
    if args.prices:
        result["event_returns"] = event_returns(rows, prices_by_symbol(args.prices), args.benchmark.upper(), args.quote_tolerance)
    if args.pnl:
        result["matched_outcomes"] = paired_outcomes(rows, read_csv(args.pnl), args.reduction_factor)
        result["assumed_fraction_after_reduction"] = args.reduction_factor
    print(json.dumps(result, ensure_ascii=True, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
