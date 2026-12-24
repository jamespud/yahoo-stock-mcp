export interface Version {
  id: string;
  key: string;
  observedAt: number;
  availableAt: number | null;
  revision: string | null;
  value: string | null;
  flags: string[];
}

export function selectVersion(rows: Version[], asOf: number, strict: boolean): Version | null {
  const eligible = rows.filter((row) => row.observedAt <= asOf && (!strict || (row.availableAt !== null && row.availableAt <= asOf && !row.flags.includes("unverified"))));
  if (!eligible.length) return null;
  return eligible.sort((a, b) => b.observedAt - a.observedAt || String(b.revision ?? "").localeCompare(String(a.revision ?? "")))[0];
}

export function freshness(latest: number | null, expected: number | null): "fresh" | "stale" | "unknown" {
  if (latest === null || expected === null) return "unknown";
  return latest >= expected ? "fresh" : "stale";
}
