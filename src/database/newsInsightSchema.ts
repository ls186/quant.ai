import type { Client } from "@libsql/client";

export const NEWS_INSIGHT_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS news_insight_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  feed_urls TEXT NOT NULL DEFAULT '[]',
  lookback_hours INTEGER NOT NULL DEFAULT 24,
  max_items INTEGER NOT NULL DEFAULT 30,
  item_count INTEGER NOT NULL DEFAULT 0,
  source_count INTEGER NOT NULL DEFAULT 0,
  direction TEXT,
  confidence REAL,
  impact_score REAL,
  related_symbols TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  key_events TEXT NOT NULL DEFAULT '[]',
  risks TEXT NOT NULL DEFAULT '[]',
  opportunities TEXT NOT NULL DEFAULT '[]',
  prompt_snapshot TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS news_insight_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  source TEXT,
  published_at TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, url)
);

CREATE TABLE IF NOT EXISTS news_insight_articles (
  version_id TEXT PRIMARY KEY,
  article_id TEXT NOT NULL,
  url TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_insight_articles_seen ON news_insight_articles(last_seen_at);

CREATE TABLE IF NOT EXISTS news_insight_summary_inputs (
  run_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  reused_run_id TEXT
);

CREATE TABLE IF NOT EXISTS news_insight_run_evidence (
  run_id TEXT NOT NULL,
  article_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  feed_url TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, article_id)
);
CREATE INDEX IF NOT EXISTS idx_news_insight_run_evidence_version ON news_insight_run_evidence(version_id);

CREATE TABLE IF NOT EXISTS news_insight_publications (
  run_id TEXT PRIMARY KEY,
  available_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_publications_available ON news_insight_publications(available_at);

CREATE TABLE IF NOT EXISTS news_insight_event_catalog (
  event_id TEXT PRIMARY KEY,
  first_available_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS news_insight_run_events (
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_news_run_events_event ON news_insight_run_events(event_id);
CREATE TABLE IF NOT EXISTS news_insight_observation_events (
  observation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (observation_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_news_observation_events_run ON news_insight_observation_events(run_id);
CREATE TABLE IF NOT EXISTS news_insight_decision_observations (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  environment TEXT NOT NULL,
  baseline_action TEXT NOT NULL,
  phase TEXT NOT NULL,
  symbol TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  run_id TEXT,
  event_ids TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  reference TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_decision_observed ON news_insight_decision_observations(observed_at);
CREATE INDEX IF NOT EXISTS idx_news_decision_run ON news_insight_decision_observations(run_id);

CREATE TABLE IF NOT EXISTS news_insight_refresh_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT,
  expires_at INTEGER NOT NULL,
  manual_after INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS news_insight_feed_state (
  url TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  items_json TEXT,
  checked_at TEXT NOT NULL,
  last_success_at TEXT,
  status TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_news_insight_runs_completed ON news_insight_runs(completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_insight_runs_status_completed ON news_insight_runs(status, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_insight_items_run ON news_insight_items(run_id);
CREATE INDEX IF NOT EXISTS idx_news_insight_items_url ON news_insight_items(url);

CREATE TABLE IF NOT EXISTS macro_calendar_source_events (
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  date_key TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  exact_time INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  forecast TEXT,
  previous TEXT,
  sep INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (source, kind, date_key)
);
CREATE INDEX IF NOT EXISTS idx_macro_calendar_events_time ON macro_calendar_source_events(scheduled_at);

CREATE TABLE IF NOT EXISTS macro_calendar_source_state (
  source TEXT PRIMARY KEY,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
`;

/** 影子记录表的增量列：日历事件窗口的判定与反事实结果。 */
const OBSERVATION_COLUMNS: Array<[string, string]> = [
	["calendar_action", "TEXT"],
	["calendar_event_ids", "TEXT"],
	["calendar_counterfactual", "TEXT"],
	["overlay_mode", "TEXT"],
];

async function ensureObservationColumns(client: Pick<Client, "execute" | "executeMultiple">): Promise<void> {
	const info = await client.execute("PRAGMA table_info(news_insight_decision_observations)");
	const names = new Set(info.rows.map(row => String(row.name)));
	for (const [name, type] of OBSERVATION_COLUMNS) {
		if (!names.has(name)) await client.execute(`ALTER TABLE news_insight_decision_observations ADD COLUMN ${name} ${type}`);
	}
}

const initialized = new WeakMap<Pick<Client, "execute" | "executeMultiple">, Promise<void>>();

export function ensureNewsInsightTables(client: Pick<Client, "execute" | "executeMultiple">): Promise<void> {
	const previous = initialized.get(client);
	if (previous) return previous;
	const promise = client.executeMultiple(NEWS_INSIGHT_TABLES_SQL).then(() => ensureObservationColumns(client)).catch(error => {
		initialized.delete(client);
		throw error;
	});
	initialized.set(client, promise);
	return promise;
}
