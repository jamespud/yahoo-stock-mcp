import { venue } from "../providers/venue.js";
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
  // A matching row found during migration is not proof of ownership at capture time.
  const metadata = provider === "investing" && dataset === "snapshot"
    ? { ...(request as object), bindingPolicy: "local-v1" }
    : request;
  const insert = db.prepare(`INSERT INTO provider_snapshots
    (provider,dataset,scope,observed_at,request_json,response_json,normalized_json)
    VALUES(?,?,?,?,?,?,?)`);
  return Number(
    insert.run(provider, dataset, scope, Date.now(), JSON.stringify(metadata), response, JSON.stringify(normalized))
      .lastInsertRowid,
  );
}

type DailyBar = ReturnType<typeof import("../providers/investing-daily.js").parseInvestingDaily>["bars"][number];

// Prior archives could accept a batch newer than the quote session. Recheck
// their original evidence before ranking, without mutating archived responses.
const registered = new WeakSet<SqliteConnection["db"]>();
export function registerSnapshotChecks(db: SqliteConnection["db"]) {
  if (!registered.has(db)) {
    db.function("provider_venue", { deterministic: true }, (exchange) =>
      typeof exchange === "string" && exchange.trim() ? venue(exchange) : null);
    db.function("eligible_investing_daily", { deterministic: true }, (json) => {
      const data = JSON.parse(String(json));
      if (data.quarantined || !["match", "no_common_date"].includes(data.quoteCheck)) return 0;
      if (!data.identity?.exchange || !data.bars?.length || !Number.isFinite(Date.parse(data.latestPriceAt))) return 0;
      const status = checkDailyQuote(data.bars, data);
      return Number(status === "match" || status === "no_common_date");
    });
    registered.add(db);
  }
}

// Select the source URL and revision cutoff from an accepted batch, even when
// the most recent capture was quarantined under a different URL.
export function latestDailySnapshotId(db: SqliteConnection["db"], scope: string): number {
  registerSnapshotChecks(db);
  const row = db.prepare(`SELECT s.id,
      (i.exchange IS NULL OR i.exchange='' OR provider_venue(i.exchange)=provider_venue(json_extract(s.normalized_json,'$.identity.exchange')))
      AND (i.investing_id IS NULL OR i.investing_id=json_extract(s.normalized_json,'$.identity.investingId')) AS compatible
    FROM provider_snapshots s LEFT JOIN instruments i ON i.symbol=s.scope
    WHERE s.scope=? AND s.provider='investing' AND s.dataset='daily' AND eligible_investing_daily(s.normalized_json)
    ORDER BY compatible DESC,s.observed_at DESC,s.id DESC LIMIT 1`).get(scope);
  if (!row) throw Error("No matching Investing daily snapshot for " + scope);
  if (!row.compatible) throw Error("Provider identities changed for " + scope);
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
  registerSnapshotChecks(db);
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
        AND provider_venue(json_extract(s.normalized_json,'$.identity.exchange'))=(
          SELECT provider_venue(json_extract(normalized_json,'$.identity.exchange')) FROM provider_snapshots WHERE id=?)
        AND eligible_investing_daily(s.normalized_json)
    ) SELECT snapshotId,bar FROM revisions WHERE revision=1
      AND session >= ? AND session <= ? ORDER BY session DESC LIMIT ? OFFSET ?`,
    )
    .all(scope, cutoff, investingId, url, cutoff, from ?? "0000-01-01", to ?? "9999-12-31", limit, offset);

  return versions.map((row) => ({ ...JSON.parse(String(row.bar)), snapshotId: Number(row.snapshotId) }));
}
