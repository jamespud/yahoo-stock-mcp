import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRule, compareMembers } from "../src/providers/yahoo-criteria.js";

test("opr_criteria_is_data", () => {
  const rule = parseRule({
    criteria: {
      operator: "and",
      operands: [
        { operator: "gt", operands: ["dayvolume", 100] },
        { operator: "gt", operands: ["open_interest", 500] },
        { operator: "eq", operands: ["exchange", "OPR"] },
      ],
    },
    sortField: "open_interest",
    sortType: "DESC",
    quoteType: "OPTION",
  });
  assert.deepEqual(rule?.filters, [["dayvolume", "gt", 100], ["open_interest", "gt", 500], ["exchange", "eq", "OPR"]]);
  assert.equal(parseRule({ criteria: { operator: "evil" } }), null);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], true), false);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], false), true);
});
