import { createHash } from "node:crypto";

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

function trusted(row: Version): boolean {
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
  if (identical) return identical;
  const conflict = sameObservation.some(row => row.value !== (input.value ?? null));
  const flags = new Set(input.flags);
  if (conflict) flags.add("conflict");
  // A fresh fetch (including a repeat of a changed value) is not
  // independent confirmation. Compare against the last trusted baseline.
  const baseline = existing.filter(trusted).at(-1);
  if (!revision && existing.length && (!baseline || baseline.value !== input.value ||
      baseline.observedAt > input.observedAt)) flags.add("unconfirmed");
  const availableAt = flags.has("unconfirmed") ? null : input.availableAt;
  if (conflict) {
    const mark = db.prepare("UPDATE yahoo_versions SET flags_json = ? WHERE id = ?");
    for (const row of sameObservation) {
      if (row.value !== (input.value ?? null)) {
        const merged = [...new Set([...row.flags, "conflict"])].sort();
        mark.run(JSON.stringify(merged), row.id);
      }
    }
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
       run_id,capture_id,object_digest,commit_index,is_projection) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, input.entityKey, input.observedAt, availableAt, revision, input.value ?? null,
    JSON.stringify(sortedFlags), source?.runId ?? null, source?.captureId ?? null, source?.digest ?? null,
    source?.seq ?? null, Number(Boolean(input.projection)));
  return {
    id, key: input.entityKey, observedAt: input.observedAt, availableAt,
    revision, source, value: input.value ?? null, flags: sortedFlags,
  };
}

export function selectVersion(rows: Version[], asOf: number, strict: boolean): Version | null {
  const eligible = rows.filter((row) => row.observedAt <= asOf &&
    (!strict || (row.availableAt !== null && row.availableAt <= asOf && trusted(row))));
  if (!eligible.length) return null;
  return eligible.sort((a, b) =>
    b.observedAt - a.observedAt ||
    String(b.revision ?? "").localeCompare(String(a.revision ?? "")) ||
    b.id.localeCompare(a.id)
  )[0];
}

export function freshness(latest: number | null, expected: number | null): "fresh" | "stale" | "unknown" {
  if (latest === null || expected === null) return "unknown";
  return latest >= expected ? "fresh" : "stale";
}
