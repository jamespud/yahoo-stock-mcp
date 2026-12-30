import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as yahoo from "../src/providers/yahoo-supplements.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";

const range = { from: "2026-12-29", to: "2026-12-30" };
const envelope = (result: object) => ({ finance: { result: [result] } });

function fixture(t: TestContext, dataset: keyof typeof yahoo.calendars, dates: unknown[], flat = false) {
  const keys = yahoo.calendars[dataset].split(" ").reverse();
  const rows = dates.map((date) => keys.map((key) => (key === "startdatetime" ? date : key)));
  const doc = { columns: flat ? keys : keys.map((id) => ({ id })), rows };
  const bodyText = JSON.stringify(envelope({ total: 100, ...(flat ? doc : { documents: [doc] }) }), null, 2);
  t.mock.method(YahooCaptureTransport.prototype, "capture", async () => ({ status: 200, bodyText }));
  return bodyText;
}

test("UTC boundaries apply after offset conversion and raw rows drive pagination", async (t) => {
  const raw = fixture(t, "economic_event", [
    "2026-12-28T19:00:00-05:00",
    "2026-12-29T00:01:00+0100",
    "2026-12-30T00:59:59.999+01:00",
    "2026-12-30T00:00:00Z",
  ]);
  const page = await yahoo.yahooSupplement({ dataset: "economic_event", ...range, offset: 50 });
  assert.deepEqual(
    page.rows.map((row: any) => row.startdatetime),
    ["2026-12-29T00:00:00.000Z", "2026-12-29T23:59:59.999Z"],
  );
  assert.equal(page.raw, raw);
  assert.equal(page.total, 100);
  assert.equal(page.nextOffset, 54);
  assert.equal(page.droppedOutOfRange, 2);
});

test("flat calendar with string IDs advances even when every row is excluded", async (t) => {
  fixture(t, "splits", [range.to], true);
  const page = await yahoo.yahooSupplement({ dataset: "splits", ...range });
  assert.deepEqual(page.rows, []);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.droppedOutOfRange, 1);
});

test("date-only and unzoned times use UTC", async (t) => {
  fixture(t, "ipo_info", [range.from, range.from + "T23:59:00"]);
  const page = await yahoo.yahooSupplement({ dataset: "ipo_info", ...range, offset: 98 });
  assert.equal(page.rows.length, 2);
  assert.equal(page.rows[0].ticker, "ticker");
  assert.equal(page.nextOffset, null);
  assert.equal(page.droppedOutOfRange, 0);
});

for (const invalid of ["2026-02-29", "2026-12-29T24:00:00Z", "2026-12-29T00:60:00Z", "2026-12-29junk", 123]) {
  test("reject invalid calendar time " + invalid, async (t) => {
    fixture(t, "splits", [invalid]);
    await assert.rejects(yahoo.yahooSupplement({ dataset: "splits", ...range }), /calendar/);
  });
}

test("reject invalid ranges before transport", async (t) => {
  fixture(t, "splits", [range.from]);
  for (const from of [undefined, "2026-02-30", range.to, "2027-01-01"]) {
    await assert.rejects(yahoo.yahooSupplement({ dataset: "splits", ...range, from }), /calendar/);
  }
});

test("calendar document prefers nested data and falls back to valid result columns", () => {
  const nested = { columns: [{ id: "ticker" }], rows: [["ABC"]] };
  const flat = { columns: ["epsactual"], rows: [[1]] };
  assert.deepEqual(yahoo.yahooCalendarDocument(envelope({ ...flat, documents: [nested] })), nested);
  const doc = yahoo.yahooCalendarDocument(envelope({ ...flat, documents: [{ rows: [] }] }));
  assert.deepEqual(doc?.columns, [{ id: "epsactual" }]);
  assert.deepEqual(doc?.rows, [[1]]);
  for (const columns of [[{}], [""], ["ticker", { id: "ticker" }]]) {
    assert.ok(!yahoo.yahooCalendarDocument(envelope({ columns, rows: [] })));
  }
});
