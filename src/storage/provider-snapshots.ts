import { checkDailyQuote } from "../providers/investing-daily.js";
import type { SqliteConnection } from "./database.js";
import type { Provider } from "../providers/priority.js";

export function archiveSnapshot(
  db: SqliteConnection["db"],
  provider: Provider,
  dataset: string,
  scope: string,
  request: unknown,
  response: string,
  normalized: unknown,
) {
  const insert = db.prepare(`INSERT INTO provider_snapshots
    (provider,dataset,scope,observed_at,request_json,response_json,normalized_json)
    VALUES(?,?,?,?,?,?,?)`);
  return Number(
    insert.run(provider, dataset, scope, Date.now(), JSON.stringify(request), response, JSON.stringify(normalized))
      .lastInsertRowid,
  );
}

type DailyBar = ReturnType<typeof import("../providers/investing-daily.js").parseInvestingDaily>["bars"][number];

// Prior archives could accept a batch newer than the quote session. Recheck
// their original evidence before ranking, without mutating archived responses.
const registered = new WeakSet<SqliteConnection["db"]>();
function eligibleDaily(db: SqliteConnection["db"]) {
  if (!registered.has(db)) {
    db.function("eligible_investing_daily", { deterministic: true }, (json) => {
      const data = JSON.parse(String(json));
      if (data.quarantined || !["match", "no_common_date"].includes(data.quoteCheck)) return 0;
      if (!data.identity?.exchange || !data.bars?.length || !Number.isFinite(Date.parse(data.latestPriceAt))) return 0;
      const status = checkDailyQuote(data.bars, data);
      return Number(status === "match" || status === "no_common_date");
    });
    registered.add(db);
  }
  return "eligible_investing_daily(s.normalized_json)";
}

// Select the source URL and revision cutoff from an accepted batch, even when
// the most recent capture was quarantined under a different URL.
export function latestDailySnapshotId(db: SqliteConnection["db"], scope: string): number {
  const row = db.prepare(`SELECT s.id FROM provider_snapshots s
    WHERE s.scope=? AND s.provider='investing' AND s.dataset='daily' AND ${eligibleDaily(db)}
    ORDER BY s.observed_at DESC,s.id DESC LIMIT 1`).get(scope);
  if (!row) throw Error("No matching Investing daily snapshot for " + scope);
  return Number(row.id);
}

export function investingSeries(
  db: SqliteConnection["db"],
  scope: string,
  cutoff: number,
  investingId: number,
  url: string,
  limit: number,
  offset = 0,
  from?: string,
  to?: string,
): (DailyBar & { snapshotId: number })[] {
  // Keep overlapping imports auditable. A pinned page ID also fixes the revision cutoff.
  const versions = db
    .prepare(
      `WITH revisions AS (
      SELECT s.id AS snapshotId, b.value AS bar,
        json_extract(b.value,'$.date') AS session,
        row_number() OVER (PARTITION BY json_extract(b.value,'$.date') ORDER BY s.id DESC) AS revision
      FROM provider_snapshots s, json_each(s.normalized_json,'$.bars') b
      WHERE s.provider='investing' AND s.dataset='daily' AND s.scope=? AND s.id<=?
        AND json_extract(s.normalized_json,'$.identity.investingId')=?
        AND json_extract(s.normalized_json,'$.url')=?
        AND ${eligibleDaily(db)}
    ) SELECT snapshotId,bar FROM revisions WHERE revision=1
      AND session >= ? AND session <= ? ORDER BY session DESC LIMIT ? OFFSET ?`,
    )
    .all(scope, cutoff, investingId, url, from ?? "0000-01-01", to ?? "9999-12-31", limit, offset);

  return versions.map((row) => ({ ...JSON.parse(String(row.bar)), snapshotId: Number(row.snapshotId) }));
}
