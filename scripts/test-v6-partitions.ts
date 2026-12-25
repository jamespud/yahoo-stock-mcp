import { test } from "node:test";
import assert from "node:assert/strict";
import { split, proveScreen } from "../src/services/yahoo-partitions.js";
import type { Rule } from "../src/providers/yahoo-criteria.js";

test("clamp_drift_and_ties", () => {
  const rule: Rule = { quoteType: "OPTION", sortField: "open_interest", sortType: "DESC", filters: [["exchange", "eq", "OPR"]] };
  const parts = split(rule, "open_interest", 100);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0].filters.at(-1), ["open_interest", "lt", 100]);
  assert.deepEqual(parts[1].filters.at(-1), ["open_interest", "gte", 100]);

  const ids = Array.from({ length: 10_000 }, (_, i) => `id-${i + 1}`);
  const short = proveScreen({ members: ids, total: 21_928 }, 1);
  assert.deepEqual([short.matched, short.memberComplete], [10_000, false]);
  const complete = Array.from({ length: 21_928 }, (_, i) => `id-${i + 1}`);
  const proof = proveScreen({ members: complete, rawMembers: ids, total: 21_928 }, 1);
  assert.deepEqual([proof.rawUnique, proof.matched, proof.memberComplete, proof.rankComplete], [10_000, 21_928, true, false]);
  const moved = proveScreen({ members: ["A", "C"], total: 2, previousMembers: ["A", "B"] }, 1);
  assert.equal(moved.memberComplete, false);
  const drift = proveScreen({ members: ["A", "B"], total: 2, previousTotal: 3 }, 1);
  assert.equal(drift.round, 2);
  assert.equal(drift.rankComplete, false);
});
