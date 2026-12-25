import { createHash } from "node:crypto";
import { classifyYahooFinancialStatement, parseYahooFundamentalsResponse } from "../providers/yahoo.js";

interface VersionSource {
  runId: string;
  captureId: string;
  digest: string;
  seq: number;
}

export interface Version {
  source?: VersionSource;
  id: string;
  key: string;
  observedAt: number;
  availableAt: number | null;
  revision: string | null;
  value: string | null;
  flags: string[];
}

export interface VersionInput {
  source?: VersionSource;
  projection?: boolean;
  evidenceId?: string;
  comparison?: ReturnType<typeof seriesComparison>;
  entityKey: string;
  observedAt: number;
  availableAt: number | null;
  revision?: string | null;
  value?: string | null;
  flags?: string[];
}

function mapVersion(row: any): Version {
  return {
    id: String(row.id),
    ...(row.run_id == null ? {} : { source: {
      runId: String(row.run_id), captureId: String(row.capture_id),
      digest: String(row.object_digest), seq: Number(row.commit_index),
    } }),
    key: String(row.entity_key),
    observedAt: Number(row.observed_at),
    availableAt: row.available_at == null ? null : Number(row.available_at),
    revision: row.revision == null ? null : String(row.revision),
    value: row.value_text == null ? null : String(row.value_text),
    flags: JSON.parse(String(row.flags_json ?? "[]")),
  };
}

export function readVersions(db: any, entityKey: string): Version[] {
  return db.prepare(
    "SELECT * FROM yahoo_versions WHERE entity_key = ? ORDER BY observed_at, revision, id"
  ).all(entityKey).map(mapVersion);
}

// Statement identity includes basis and currency, but the standard table has
// only one slot for all variants. Bound the lookup by its indexed key prefix.
export function statementVersions(db: any, statementKey: string) {
  const prefix = statementKey + "|";
  const rows = db.prepare(`SELECT p.*, e.available_at AS evidence_available, e.flags_json AS evidence_flags
    FROM yahoo_versions p LEFT JOIN yahoo_versions e ON e.id=p.evidence_id AND e.is_projection=0
      AND e.run_id=p.run_id AND e.capture_id=p.capture_id AND e.object_digest=p.object_digest
      AND e.commit_index=p.commit_index AND e.observed_at=p.observed_at
    WHERE p.is_projection=1 AND p.entity_key BETWEEN ? AND ?`).all(prefix, prefix + "\u{10ffff}");
  return rows.map((row: any) => {
    const version = mapVersion(row);
    if (row.evidence_id != null) {
      version.flags = [...new Set<string>([...version.flags, ...JSON.parse(row.evidence_flags ?? "[]")])];
      if (row.evidence_available == null) version.availableAt = null;
    }
    const suffix = version.key.slice(prefix.length);
    const separator = suffix.indexOf("|");
    return { ...version, basis: suffix.slice(0, separator), currency: suffix.slice(separator + 1) };
  }) as (Version & { basis: string; currency: string })[];
}

// Only compare source revisions with an explicit common numeric sequence.
// A later fetch of revision 2 cannot supersede revision 10.
function revisionOrder(a: Version, b: Version): number {
  if (a.key !== b.key || !a.revision || !b.revision) return 0;
  const left = /^(.*?)([0-9]+)$/.exec(a.revision);
  const right = /^(.*?)([0-9]+)$/.exec(b.revision);
  if (!left || !right || left[1] !== right[1]) return 0;
  const delta = BigInt(right[2]) - BigInt(left[2]);
  return delta > 0n ? 1 : delta < 0n ? -1 : 0;
}

export function statementWinner(versions: ReturnType<typeof statementVersions>) {
  return versions.filter(isTrustedVersion).sort((a, b) =>
    revisionOrder(a, b) || b.observedAt - a.observedAt ||
    Number(b.basis === "reported") - Number(a.basis === "reported") ||
    b.key.localeCompare(a.key) || b.id.localeCompare(a.id)
  )[0];
}

// Called inside the ingestion transaction. Only repair the statement still
// pointing at this revoked capture, never an independent provider's row.
function withdrawConflict(db: any, evidenceId: string) {
  const affected = db.prepare(`SELECT f.id,p.entity_key FROM yahoo_versions p JOIN financial_statements f
    ON f.yahoo_version_id=p.id WHERE p.evidence_id=? AND f.source='yahoo'`).all(evidenceId);
  for (const row of affected) {
    const statementKey = row.entity_key.split("|").slice(0, -2).join("|");
    reconcileStatement(db, row.id, statementKey);
  }
}

function reconcileStatement(db: any, id: number, statementKey: string) {
  const winner = statementWinner(statementVersions(db, statementKey));
  if (winner) {
    db.prepare(`UPDATE financial_statements SET value=?,currency=?,value_basis=?,yahoo_version_id=? WHERE id=?`)
      .run(winner.value, winner.currency, winner.basis, winner.id, id);
  } else {
    db.prepare("DELETE FROM financial_statements WHERE id=?").run(id);
  }
}

export function captureSource(db: any, runId: string, captureId: string): VersionSource {
  const ref = db.prepare(
    "SELECT object_digest,commit_index FROM yahoo_capture_refs WHERE run_id=? AND capture_id=?"
  ).get(runId, captureId);
  if (!ref) throw new Error("missing Yahoo version capture reference");
  return { runId, captureId, digest: String(ref.object_digest), seq: Number(ref.commit_index) };
}

const bodyDigest = /^[a-f0-9]{64}$/i;

// Older callers passed the body hash in revision. Resolve only an unambiguous
// observation at ingestion, never infer a link from the entity at freeze time.
function legacySource(db: any, input: VersionInput): VersionSource | undefined {
  if (!input.revision || !bodyDigest.test(input.revision)) return;
  const matches = db.prepare(`
    SELECT r.run_id,r.capture_id,r.commit_index,c.fetched_at,o.value
    FROM yahoo_capture_refs r JOIN yahoo_captures c ON c.run_id=r.run_id AND c.id=r.capture_id
    JOIN yahoo_observations o ON o.run_id=r.run_id AND o.capture_id=r.capture_id
    WHERE r.object_digest=? AND o.fetched_at=c.fetched_at
      AND o.symbol||'|'||c.path||'|'||o.series_key||'|'||o.as_of_date||'|'||o.period||'|'||o.currency||'|'||o.basis=?
  `).all(input.revision, input.entityKey).filter((row: any) =>
    Date.parse(row.fetched_at) === input.observedAt && String(row.value) === input.value);
  if (matches.length !== 1) return;
  const row = matches[0];
  return { runId: row.run_id, captureId: row.capture_id, digest: input.revision, seq: row.commit_index };
}

// Preserve exact decimal tokens when scaling explicit statement units.
// The original spelling and unit remain on the linked source observation.
const unitPowers = new Map([["thousands", 3], ["millions", 6], ["billions", 9]]);
export function statementAmount(value: string, unit: string) {
  const places = unitPowers.get(unit.trim().toLowerCase());
  if (!places) return value;
  const [digits, exponent = "0"] = value.split(/[Ee]/);
  return digits + "e" + (BigInt(exponent) + BigInt(places));
}

export function seriesComparison(symbol: string, key: string, date: string, period: string,
  basis: string, currency: string, unit = "") {
  const scale = unit.trim().toLowerCase();
  const dimension = scale === "ones" || unitPowers.has(scale) ? "" : scale;
  return {
    key: JSON.stringify([symbol.toUpperCase(), key, date, period, basis, dimension]),
    currency: currency.trim().toUpperCase(),
    unit,
  };
}

function conflictingPeers(db: any, comparison: ReturnType<typeof seriesComparison>, source: VersionSource,
  observedAt: number, entityKey: string, value: string) {
  const amount = comparisonValue(statementAmount(value, comparison.unit));
  const peers = db.prepare(`SELECT * FROM yahoo_versions WHERE comparison_key=? AND entity_key<>?
    AND (run_id=? OR observed_at=?)`).all(comparison.key, entityKey, source.runId, observedAt);
  return peers.filter((peer: any) => peer.comparison_currency !== comparison.currency ||
    comparisonValue(statementAmount(peer.value_text, peer.entity_key.split("|")[7] ?? "")) !== amount);
}

// Comparison only. Ledger identity and capture joins always use the original token.
function comparisonValue(value: string | null): string | null {
  if (value === null) return null;
  const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!parts) return value;
  const [, sign, integer, fraction = "", exponent = "0"] = parts;
  const digits = (integer + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  // Keep the exponent separate so even very small values need no zero padding.
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = BigInt(exponent) + BigInt(digits.length - end - fraction.length);
  return sign + digits.slice(0, end) + "e" + power;
}

export function isTrustedVersion(row: Version): boolean {
  if (row.revision && (row.revision === row.source?.digest ||
      (!row.source && bodyDigest.test(row.revision)))) return false;
  return row.availableAt !== null && !row.flags.some(flag =>
    flag === "unverified" || flag === "unconfirmed" || flag === "conflict");
}

export function recordVersion(db: any, input: VersionInput): Version {
  if (!input.entityKey) throw new Error("version entityKey is required");
  if (!Number.isSafeInteger(input.observedAt) || input.observedAt < 0) throw new Error("version observedAt must be a UTC millisecond");
  if (input.availableAt !== null && (!Number.isSafeInteger(input.availableAt) || input.availableAt < 0)) {
    throw new Error("version availableAt must be null or a UTC millisecond");
  }
  const source = input.source ?? legacySource(db, input);
  const revision = input.revision && input.revision !== source?.digest ? input.revision : null;
  const existing = readVersions(db, input.entityKey);
  const sameObservation = existing.filter(row => row.observedAt === input.observedAt ||
    (source && row.source?.runId === source.runId));
  const identical = sameObservation.find(row => row.observedAt === input.observedAt &&
    row.revision === revision && row.value === (input.value ?? null) &&
    row.source?.runId === source?.runId && row.source?.captureId === source?.captureId &&
    row.source?.digest === source?.digest && row.source?.seq === source?.seq);
  if (identical) {
    // On an upgrade, only an exact replay can bind a previously unlinked row.
    if (input.projection && input.evidenceId) {
      db.prepare("UPDATE yahoo_versions SET evidence_id=? WHERE id=? AND evidence_id IS NULL")
        .run(input.evidenceId, identical.id);
    }
    // A later capture can invalidate a source that was already projected.
    // Replaying the original capture must carry that evidence into its row.
    if (input.projection && (input.availableAt === null && identical.availableAt !== null ||
        input.flags?.some(flag => !identical.flags.includes(flag)))) {
      if (input.availableAt === null) identical.availableAt = null;
      identical.flags = [...new Set([...identical.flags, ...(input.flags ?? [])])].sort();
      db.prepare("UPDATE yahoo_versions SET flags_json=?,available_at=? WHERE id=?")
        .run(JSON.stringify(identical.flags), identical.availableAt, identical.id);
    }
    return identical;
  }
  const value = comparisonValue(input.value ?? null);
  const disagreements = sameObservation.filter(row => comparisonValue(row.value) !== value);
  if (input.comparison && source && input.value != null) {
    for (const peer of conflictingPeers(db, input.comparison, source, input.observedAt, input.entityKey, input.value))
      disagreements.push(mapVersion(peer));
  }
  const flags = new Set(input.flags);
  if (disagreements.length) flags.add("conflict");
  // Ingestion must not confirm a change by repeated fetches. Replay already
  // carries the source flags and can only compare to admissible prior writes.
  const baseline = existing.filter(row => isTrustedVersion(row) &&
    (!input.projection || row.observedAt <= input.observedAt))
    .sort((a, b) => revisionOrder(a, b) || b.observedAt - a.observedAt)[0];
  const unconfirmed = baseline
    ? comparisonValue(baseline.value) !== value || baseline.observedAt > input.observedAt
    : !input.projection && existing.length > 0;
  if (!revision && unconfirmed) flags.add("unconfirmed");
  const availableAt = flags.has("unconfirmed") ? null : input.availableAt;
  if (disagreements.length) {
    const mark = db.prepare("UPDATE yahoo_versions SET flags_json = ? WHERE id = ?");
    for (const row of disagreements) {
      const merged = [...new Set([...row.flags, "conflict"])].sort();
      mark.run(JSON.stringify(merged), row.id);
    }
    if (!input.projection) for (const row of disagreements) withdrawConflict(db, row.id);
  }
  const id = createHash("sha256").update(JSON.stringify({
    key: input.entityKey,
    observedAt: input.observedAt,
    revision,
    source,
    value: input.value ?? null,
    index: existing.length,
  })).digest("hex").slice(0, 32);
  const sortedFlags = [...flags].sort();
  db.prepare(
    `INSERT INTO yahoo_versions(id,entity_key,observed_at,available_at,revision,value_text,flags_json,
       run_id,capture_id,object_digest,commit_index,is_projection,evidence_id,comparison_key,comparison_currency)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, input.entityKey, input.observedAt, availableAt, revision, input.value ?? null,
    JSON.stringify(sortedFlags), source?.runId ?? null, source?.captureId ?? null, source?.digest ?? null,
    source?.seq ?? null, Number(Boolean(input.projection)), input.evidenceId ?? null,
    input.comparison?.key ?? null, input.comparison?.currency ?? null);
  return {
    id, key: input.entityKey, observedAt: input.observedAt, availableAt,
    revision, source, value: input.value ?? null, flags: sortedFlags,
  };
}

export function selectVersion(rows: Version[], asOf: number, strict: boolean): Version | null {
  const eligible = rows.filter((row) => row.observedAt <= asOf &&
    (!strict || (row.availableAt !== null && row.availableAt <= asOf && isTrustedVersion(row))));
  if (!eligible.length) return null;
  return eligible.sort((a, b) =>
    revisionOrder(a, b) || b.observedAt - a.observedAt ||
    String(b.revision ?? "").localeCompare(String(a.revision ?? "")) ||
    b.id.localeCompare(a.id)
  )[0];
}

export function freshness(latest: number | null, expected: number | null): "fresh" | "stale" | "unknown" {
  if (latest === null || expected === null) return "unknown";
  return latest >= expected ? "fresh" : "stale";
}

// Run once inside 0032, before any reader can see the new nullable links.
// Use the capture-bound ledger, not yahoo_observations (deduplicated REALs).
export function migrateYahooFinancialEvidence(db: any) {
  const sources = db.prepare(`SELECT v.*,c.path,c.fetched_at FROM yahoo_versions v
    JOIN yahoo_capture_refs r ON r.run_id=v.run_id AND r.capture_id=v.capture_id
      AND r.object_digest=v.object_digest AND r.commit_index=v.commit_index
    JOIN yahoo_captures c ON c.run_id=v.run_id AND c.id=v.capture_id AND c.digest=v.object_digest
    WHERE v.is_projection=0 AND v.value_text IS NOT NULL ORDER BY v.rowid`);
  const index = db.prepare("UPDATE yahoo_versions SET comparison_key=?,comparison_currency=? WHERE id=?");
  const conflict = db.prepare(`UPDATE yahoo_versions SET flags_json=json_insert(flags_json,'$[#]','conflict')
    WHERE id=? AND NOT EXISTS (SELECT 1 FROM json_each(flags_json) WHERE value='conflict')`);
  const link = db.prepare(`UPDATE yahoo_versions SET evidence_id=?,value_text=?,entity_key=?
    WHERE is_projection=1 AND run_id=? AND capture_id=? AND object_digest=? AND commit_index=?
      AND observed_at=? AND upper(trim(entity_key))=upper(?) AND value_text=? AND evidence_id IS NULL`);
  for (const row of sources.iterate()) {
    const [symbol, path, key, date, period, currency, basis, unit = ""] = row.entity_key.split("|");
    if (!currency || !["reported", "restated"].includes(basis) || path !== row.path ||
        Date.parse(row.fetched_at) !== row.observed_at) continue;
    const comparison = seriesComparison(symbol, key, date, period, basis, currency, unit);
    index.run(comparison.key, comparison.currency, row.id);
    for (const peer of conflictingPeers(db, comparison, mapVersion(row).source!, row.observed_at, row.entity_key, row.value_text)) {
      conflict.run(peer.id);
      conflict.run(row.id);
    }
    // Reuse the provider's field mapping to disambiguate equal-valued fields
    // in a single capture. The original decimal token is matched separately.
    if (!classifyYahooFinancialStatement(key)) continue;
    const item = { asOfDate: date, periodType: period, currencyCode: currency,
      [basis + "Value"]: { raw: Number(row.value_text) } };
    const [field] = parseYahooFundamentalsResponse({ timeseries: { result: [{ [key]: [item] }] } }, [key], Infinity);
    if (!field || (field.valueBasis ?? "reported") !== basis) continue;
    const entity = [symbol, field.statementType, field.periodType, date, field.fieldName, basis, comparison.currency].join("|");
    link.run(row.id, statementAmount(row.value_text, unit), entity, row.run_id, row.capture_id, row.object_digest,
      row.commit_index, row.observed_at, entity, row.value_text);
  }

  // Preserve compact-only and independent provider rows. Re-evaluate only
  // slots that actually held a matching archived projection before upgrade.
  const published = db.prepare(`SELECT f.id,upper(coalesce(nullif(i.yahoo_symbol,''),i.symbol)) || '|' ||
      f.statement_type || '|' || f.period_type || '|' || f.period_end || '|' || f.field_name AS slot,
      f.value_basis,f.currency,f.value
    FROM financial_statements f JOIN instruments i ON i.id=f.instrument_id WHERE f.source='yahoo'`);
  const projected = db.prepare(`SELECT 1 FROM yahoo_versions p JOIN yahoo_versions e ON e.id=p.evidence_id
    WHERE p.is_projection=1 AND p.entity_key=? AND e.value_text=? LIMIT 1`);
  for (const row of published.all()) {
    if (projected.get([row.slot, row.value_basis, row.currency.trim().toUpperCase()].join("|"), row.value))
      reconcileStatement(db, row.id, row.slot);
  }
}
