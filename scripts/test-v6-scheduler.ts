import { test } from "node:test";
import assert from "node:assert/strict";
import { choose } from "../src/services/yahoo-scheduler.js";

test("oldest_background_survives_restart", () => {
  const now = Date.UTC(2026, 11, 23, 0, 0, 0);
  const oldest = { id: "oldest", market: "US", layer: 4, dueAt: now - 10_000, priority: 0, queuedAt: now - 10_000, background: true };
  const second = { id: "second", market: "US", layer: 4, dueAt: now - 5_000, priority: 0, queuedAt: now - 5_000, background: true };
  const fresh = { id: "fresh", market: "US", layer: 4, dueAt: now, priority: 0, queuedAt: now, background: true };
  const picked: Array<string | null> = [];
  for (let slot = 1; slot <= 20; slot++) picked.push(choose([oldest, second, fresh], slot, now)?.id ?? null);
  assert.deepEqual([picked[9], picked[19]], ["oldest", "second"]);
  const expiredSubscription = { id: "expired", market: "US", layer: 4, dueAt: now, priority: 0, queuedAt: now, background: true, until: now - 1 };
  assert.equal(choose([expiredSubscription], 21, now), null);
});
