import { createHash } from "node:crypto";

export interface Version {
  id: string;
  key: string;
  observedAt: number;
  availableAt: number | null;
  revision: string | null;
  value: string | null;
  flags: string[];
}

export interface VersionInput {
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
    "SELECT id,entity_key,observed_at,available_at,revision,value_text,flags_json FROM yahoo_versions WHERE entity_key = ? ORDER BY observed_at, revision, id"
  ).all(entityKey).map(mapVersion);
}

/**
 * Append an observation to the immutable version ledger. Same-time conflicting
 * values are both retained and flagged so strict readers cannot pick one
 * arbitrarily. A later stable observation is appended without rewriting prior
 * history and becomes visible at its own verified availability time.
 */
export function recordVersion(db: any, input: VersionInput): Version {
  if (!input.entityKey) throw new Error("version entityKey is required");
  if (!Number.isSafeInteger(input.observedAt) || input.observedAt < 0) throw new Error("version observedAt must be a UTC millisecond");
  if (input.availableAt !== null && (!Number.isSafeInteger(input.availableAt) || input.availableAt < 0)) {
    throw new Error("version availableAt must be null or a UTC millisecond");
  }
  const existing = readVersions(db, input.entityKey);
  const sameObservation = existing.filter((row) => row.observedAt === input.observedAt && row.revision === (input.revision ?? null));
  const identical = sameObservation.find((row) => row.value === (input.value ?? null));
  if (identical) return identical;
  const conflict = sameObservation.some((row) => row.value !== (input.value ?? null));
  const flags = [...new Set([...(input.flags ?? []), ...(conflict ? ["conflict"] : [])])].sort();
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
    revision: input.revision ?? null,
    value: input.value ?? null,
    index: existing.length,
  })).digest("hex").slice(0, 32);
  db.prepare(
    "INSERT INTO yahoo_versions(id,entity_key,observed_at,available_at,revision,value_text,flags_json) VALUES (?,?,?,?,?,?,?)"
  ).run(id, input.entityKey, input.observedAt, input.availableAt, input.revision ?? null, input.value ?? null, JSON.stringify(flags));
  return {
    id,
    key: input.entityKey,
    observedAt: input.observedAt,
    availableAt: input.availableAt,
    revision: input.revision ?? null,
    value: input.value ?? null,
    flags,
  };
}

export function selectVersion(rows: Version[], asOf: number, strict: boolean): Version | null {
  const eligible = rows.filter((row) => row.observedAt <= asOf &&
    (!strict || (row.availableAt !== null && row.availableAt <= asOf &&
      !row.flags.includes("unverified") && !row.flags.includes("conflict"))));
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
