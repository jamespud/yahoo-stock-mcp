import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRule, compareMembers } from "../src/providers/yahoo-criteria.js";

test("opr_criteria_is_data", () => {
  const payload = {
    criteria: {
      operator: "AND",
      operands: [
        { operator: "gt", operands: ["dayvolume", 100] },
        { operator: "GT", operands: ["open_interest", 500] },
        { operator: "eq", operands: ["exchange", "OPR"] },
      ],
    },
    sortField: "open_interest",
    sortType: "desc",
    quoteType: "option",
  };
  const rule = parseRule(payload);
  assert.deepEqual(rule?.filters, [["dayvolume", "gt", 100], ["open_interest", "gt", 500], ["exchange", "eq", "OPR"]]);
  assert.equal(rule?.quoteType, "OPTION");
  assert.equal(parseRule(JSON.stringify(payload))?.sortType, "DESC");
  assert.equal(parseRule({ ...payload, rawCriteria: JSON.stringify({ criteria: payload.criteria, sortField: "open_interest", sortType: "DESC", quoteType: "OPTION" }) })?.sortType, "DESC");
  assert.equal(parseRule({ criteria: { operator: "evil" } }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "gt", operands: ["x", 1] }, { operator: "gt", operands: ["x", 2] }] }, sortField: "x", sortType: "DESC", quoteType: "EQUITY" }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "eq", operands: ["url", "https://evil.example"] }] }, sortField: "x", sortType: "DESC", quoteType: "EQUITY" }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "gt", operands: ["x", 1] }] }, sortField: "x", sortType: "SIDEWAYS", quoteType: "EQUITY" }), null);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], true), false);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], false), true);
});
