import { test } from "node:test";
import assert from "node:assert/strict";
import { selectVersion, freshness } from "../src/services/yahoo-quality.js";

test("revision_without_hindsight", () => {
  const revised = [
    { id: "revised", key: "k", observedAt: 200, availableAt: 200, revision: "2", value: "2", flags: [] },
    { id: "original", key: "k", observedAt: 100, availableAt: 100, revision: "1", value: "1", flags: [] },
  ];
  assert.equal(selectVersion(revised, 150, true)?.id, "original");
  assert.equal(selectVersion([{ id: "u", key: "k", observedAt: 100, availableAt: null, revision: null, value: null, flags: ["unverified"] }], 1000, true), null);
  assert.equal(freshness(Date.UTC(1993, 8, 30), Date.UTC(2025, 0, 1)), "stale");
  assert.equal(freshness(Date.UTC(1993, 8, 30), null), "unknown");
});
