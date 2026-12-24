import { test } from "node:test";
import assert from "node:assert/strict";
import { execute, probe } from "../src/services/yahoo-command.js";

test("same_manifest_same_contract", async () => {
  const plan = await execute({ symbols: ["AAPL"], includeDiscovery: false }, { dryRun: true } as any);
  assert.equal(plan.exitCode, 0);
  assert.equal(plan.parts.length, 0);
  const probeResult = await probe("US");
  assert.equal(probeResult.status, "complete");
  assert.equal(probeResult.businessWrites, 0);
});
