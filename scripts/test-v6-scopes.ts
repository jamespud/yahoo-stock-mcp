import { test } from "node:test";
import assert from "node:assert/strict";
import { planScopes } from "../src/services/yahoo-scopes.js";
import { validateManifest } from "../src/services/yahoo-full.service.js";

const now = Date.UTC(2026, 11, 23, 0, 0, 0);

test("symbol_and_screen_are_independent", async () => {
  const manifest = validateManifest({
    symbols: ["AAPL"],
    includeDiscovery: false,
    strategy: "full",
  });
  const symbolPlans = planScopes(manifest, now);
  const spawned = symbolPlans.flatMap((p) => p.tasks);
  assert.equal(spawned.some((t) => t.scopeKey.startsWith("market:")), false);
  assert.ok(spawned.some((t) => t.dataset === "quote"));

  const screenManifest = validateManifest({ screens: ["day_gainers"] });
  const plans = planScopes(screenManifest, now);
  assert.equal(plans.length, 1);
  assert.deepEqual(
    plans.flatMap((p) => p.tasks.map((t) => t.variant)),
    ["predefined:day_gainers:0"]
  );
});
