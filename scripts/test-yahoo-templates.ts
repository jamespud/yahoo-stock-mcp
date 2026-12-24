import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { embeddedTypes, parseTemplate, templateLinks, type TemplateField } from "../src/providers/yahoo-template-parser.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { currentCatalog, recordTemplate, registrySummary, writeSnapshot } from "../src/storage/yahoo-registry.js";

const root = "https://s.yimg.com/uc/finance/nimbus/_app/immutable/";
const seed = "https://finance.yahoo.com/quote/AAPL/financials/";
const entry = root + "entry/app.BK6y3tU3.js";
const layout = root + "nodes/41.DjGapfR5.js";
const stats = root + "nodes/219.rlFfwMwo.js";
const index = root + "chunks/41.CR4xbnkg.js";
const income = root + "chunks/lazy-v2-incomeStatement_N.B_kMnZU9.js";
const valuation = root + "chunks/ValuationMeasuresToolbar.BVv2utgL.js";

// Minimized data from the financials, key-statistics and Nimbus captures.
const rows = `[{key:"TotalRevenue",title:"TOTAL_REVENUE",dataId:"EQT07",level:1,unitClass:"currency",
  children:[{key:"BusinessRevenue",title:"BUSINESS_REVENUE",dataId:"EQX1P",level:2,unitClass:"currency"}]},
  {key:"Heading",title:"HEADING",level:1,unitClass:"text"},
  {key:"BasicEPS",title:"BASIC_EPS",dataId:"EQBQ4",level:1,unitClass:"perShare",useRaw:!1}]`;

test("statement rows keep their own IDs and units through headings and nested children", () => {
  assert.deepEqual(parseTemplate(income, rows), [
    { template: "incomeStatement_N", id: "EQT07", name: "TotalRevenue", unit: "currency", periods: ["12M", "3M", "TTM"] },
    { template: "incomeStatement_N", id: "EQX1P", name: "BusinessRevenue", unit: "currency", periods: ["12M", "3M", "TTM"] },
    { template: "incomeStatement_N", id: "EQBQ4", name: "BasicEPS", unit: "perShare", periods: ["12M", "3M", "TTM"] },
  ]);
  const balance = '{key:"TotalAssets",title:"TOTAL_ASSETS",dataId:"EQYZU",level:1,unitClass:"currency"}';
  assert.deepEqual(parseTemplate(root + "chunks/lazy-v2-balanceSheet_B.C3gkuP87.js", balance)[0].periods, ["12M", "3M"]);
  const cash = '{key:"PurchaseOfInvestmentProperties",title:"PURCHASE",dataId:"EQ001",level:2,unitClass:"currency"}';
  assert.deepEqual(parseTemplate(root + "chunks/lazy-v2-cashFlow_I.DddOqAuV.js", cash)[0].periods, ["12M", "3M", "TTM"]);
});

test("valuation mapping has no unit and only the diluted series skips monthly and annual probes", () => {
  const map = 'Re={DilutedMarketCap:"EQWNT",MarketCap:"EQIBT",ForwardPeRatio:"EQCGB"}';
  assert.deepEqual(parseTemplate(valuation, map), [
    { template: "valuation", id: "EQWNT", name: "DilutedMarketCap", unit: "", periods: ["3M", "TTM"] },
    { template: "valuation", id: "EQIBT", name: "MarketCap", unit: "", periods: ["3M", "TTM", "1M", "12M"] },
    { template: "valuation", id: "EQCGB", name: "ForwardPeRatio", unit: "", periods: ["3M", "TTM", "1M", "12M"] },
  ]);
});

test("malformed field names, IDs and units cannot supply a partial match or borrow another row", () => {
  for (const name of ["__proto__", "constructor", "toString", "A.B", "A-B", "A/B", "A B", "X\nRevenue", "A".repeat(5000)]) {
    assert.deepEqual(parseTemplate(income, `{key:"${name}",title:"X",dataId:"EQXYZ",level:1,unitClass:"currency"}`), []);
    assert.deepEqual(parseTemplate(valuation, `Re={${name}:"EQXYZ"}`), []);
  }
  assert.deepEqual(parseTemplate(income, '{key:"Good",title:"G"},{dataId:"EQXYZ",level:1,unitClass:"currency"}'), []);
  assert.deepEqual(parseTemplate(income, '{key:"Good",title:"G",dataId:"EQXYZ0",level:1,unitClass:"currency"}'), []);
  assert.deepEqual(parseTemplate(income, '{key:"Good",title:"G",dataId:"EQXYZ",level:1,unitClass:"../bad"}'), []);
  assert.deepEqual(parseTemplate(valuation, 'Re={MarketCap:"EQIBT"+suffix}'), []);
});

test("only the app entry, financial layout, statistics page and their template imports are followed", () => {
  const html = `<script>import("${root}entry/start.M8nTLJVr.js"), import("${entry}"), import("${entry}")</script>`;
  assert.deepEqual(templateLinks(seed, html), [entry]);
  // A quote in the entry bundle's URL matcher must not start a string.
  const routes = `const qt=/[^"<>?#]*/gi; i.startsWith("//");import("../nodes/39.CYf3-Zi0.js"),import("../nodes/41.DjGapfR5.js"),import("../nodes/189.D_FMOrBT.js"),import("../nodes/219.rlFfwMwo.js"),
    "/(app)/quote/[symbol]/(financials)/financials":[189,[2,39,41]],
    "/(app)/quote/[symbol]/key-statistics":[219,[2,39]]`;
  assert.deepEqual(templateLinks(entry, routes), [layout, stats]);
  assert.deepEqual(templateLinks(entry, routes.replaceAll("41", "55")), [layout.replace("41", "55"), stats]);
  assert.deepEqual(templateLinks(layout, 'import{L as e,_ as n}from"../chunks/41.CR4xbnkg.js"'), [index]);
  assert.deepEqual(templateLinks(stats, 'import{a as st}from"../chunks/ValuationMeasuresToolbar.BVv2utgL.js"'), [valuation]);
  assert.deepEqual(templateLinks(index, `import("./lazy-v2-incomeStatement_N.B_kMnZU9.js"),
    import("./lazy-financials-incomeStatement_N.C0muD2kD.js")`), [income]);
  assert.deepEqual(templateLinks(income, 'import("./lazy-v2-cashFlow_B.BpreGFAx.js")'), []);
});

test("discovery rejects untrusted origins, path normalization tricks, fake names and unrelated bundles", () => {
  for (const bad of [
    root.replace("https:", "http:"), root.replace("s.yimg.com", "s.yimg.com.evil.org"),
    root.replace("s.yimg.com", "evil@s.yimg.com"), root.replace("s.yimg.com", "s.yimg.com:8080"),
    root.replace("nimbus", "other"), root + "x/../", root + "%2e%2e/", "//s.yimg.com/",
  ]) {
    assert.deepEqual(templateLinks(seed, `<script>import("${bad}entry/app.abc.js")</script>`), []);
    assert.deepEqual(parseTemplate(income.replace(root, bad), rows), []);
  }
  assert.deepEqual(templateLinks("https://evil.org/", `<script>import("${entry}")</script>`), []);
  assert.deepEqual(templateLinks(layout, 'import{a}from"../chunks/42.abc.js"'), []);
  for (const name of [
    "lazy-v2-incomeStatement_N.hash.js?x", "lazy-v2-incomeStatement_N.hash.js#x",
    "lazy-v2-incomeStatement_N.hash.js.map", "lazy-v2-incomeStatement_N.hash.js/other.js",
    "lazy-v2-__proto___N.hash.js", "lazy-v2-cashFlow_N.foo.bar.js", "../chunks/lazy-v2-cashFlow_N.hash.js",
  ]) {
    assert.deepEqual(templateLinks(index, `import("./${name}")`), []);
    assert.deepEqual(parseTemplate(root + "chunks/" + name, rows), []);
  }
});

const url = "https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/AAPL";
test("embedded type lists are decoded once, deduplicated and not truncated at 300 characters", () => {
  const html = `<script data-sveltekit-fetched data-url="${url}?merge=false&amp;type=${"EQIBT_3M%2C".repeat(50)}EQIBT_TTM&amp;lang=en"></script>
    <script data-url = '${url}?a=b&#38;type=EQIBT_TTM,annualTotalAssets,EQYZU_12M'></script>`;
  assert.deepEqual(embeddedTypes(html), ["EQIBT_3M", "EQIBT_TTM", "annualTotalAssets", "EQYZU_12M"]);
});

test("only valid timeseries types in genuine data-url attributes are retained", () => {
  const other = url.replace("query1.", "query1.evil.");
  assert.deepEqual(embeddedTypes(`<script data-url="${other}?type=EQ001_3M"></script>
    <script data-url="${url.replace("timeseries/", "fake/")}?type=EQ002_3M"></script>
    <script x-data-url="${url}?type=EQ003_3M"></script>
    <script data-url="${url}?type=__proto__,constructor,EQ004_3M%26x,EQ005_3M%252CEQ006_3M,EQ007_3M"></script>
    <script data-url="${url}?x=y&amp;amp;type=EQ008_3M"></script>`), ["EQ007_3M"]);
});

test("script text, comments and unrelated attributes cannot manufacture HTML data-url attributes", () => {
  const html = `<!-- <script data-url="${url}?type=EQ001_3M"></script> -->
    <script>const decoy = '<script data-url="${url}?type=EQ002_3M">'</script>
    <script title=' data-url="${url}?type=EQ003_3M"' data-url="${url}?type=shares_out"></script>`;
  assert.deepEqual(embeddedTypes(html), ["shares_out"]);
});

test("only literal imports are followed, skipping comments and quoted examples", () => {
  const html = `<script>
    // import("${root}entry/app.fake1.js")
    const example = 'import("${root}entry/app.fake2.js")';
    import("${entry}")
  </script>`;
  assert.deepEqual(templateLinks(seed, html), [entry]);
  assert.deepEqual(templateLinks(index, `/* import("./lazy-v2-cashFlow_B.fake.js") */
    import("./lazy-v2-incomeStatement_N.B_kMnZU9.js")`), [income]);
});

function registry(t: TestContext) {
  const conn = openDatabase(":memory:");
  t.after(() => conn.close());
  applySqliteMigrations(conn);
  const { db } = conn;
  const fetchedAt = "2026-12-24T00:00:00Z";
  let sequence = 0;
  function start(run: string, strategy: "full" | "exhaustive" = "full") {
    db.prepare(`INSERT INTO yahoo_runs (id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES (?,?, 'test','running',?,?)`).run(run, JSON.stringify({ strategy }), fetchedAt, fetchedAt);
    const fields = currentCatalog(db, strategy);
    writeSnapshot(db, run, fields);
    return [...fields.keys()];
  }
  function record(run: string, fields: TemplateField[], keys: string[] = []) {
    const capture = { digest: String(++sequence), fetchedAt };
    return recordTemplate(db, run, capture, { source: fields[0]?.template ?? seed, fields, keys, failed: false });
  }
  function blocked(run: string, key: string) {
    const row = db.prepare("SELECT canonical,ambiguous FROM yahoo_field_mappings WHERE run_id=? AND series_key=?")
      .get(run, key);
    assert.deepEqual({ ...row }, { canonical: null, ambiguous: 1 }, run + " " + key);
  }
  return { start, record, blocked, drift: (run: string) => registrySummary(db, run).templates.drift };
}

const revenue = parseTemplate(income, rows)[0];
for (const change of [{ name: "RevisedRevenue" }, { unit: "shares" }]) {
  test(`duplicate bundled ID with changed ${Object.keys(change)[0]} is quarantined on discovery and replay`, (t) => {
    const { start, record, blocked, drift } = registry(t);
    const duplicates = [revenue, { ...revenue, ...change }];
    for (const run of ["now", "later"]) {
      start(run);
      if (run === "later") blocked(run, "EQT07_12M");
      record(run, duplicates);
      blocked(run, "EQT07_12M");
      assert.equal(drift(run), 1);
    }
  });
}

const fresh = { ...revenue, id: "EQZZZ", name: "NewIncomeLine" };
test("a new ID with conflicting rows reports drift immediately and stays blocked after a clean row", (t) => {
  const { start, record, blocked, drift } = registry(t);
  start("now");
  record("now", [fresh, { ...fresh, name: "AlternativeLine" }]);
  assert.equal(drift("now"), 1);
  record("now", [fresh]);
  blocked("now", "EQZZZ_3M");
  start("later");
  blocked("later", "EQZZZ_3M");
});

test("a second layout's name claim blocks a replacement ID in that layout now and in later snapshots", (t) => {
  const { start, record, blocked, drift } = registry(t);
  start("now");
  const other = { ...fresh, template: "incomeStatement_B" };
  record("now", [fresh]);
  record("now", [other]);
  assert.equal(drift("now"), undefined);
  record("now", [{ ...other, id: "EQZZY" }]);
  assert.equal(drift("now"), 1);
  start("later");
  record("later", [{ ...other, id: "EQZZY" }]);
  assert.equal(drift("later"), 1);
  for (const run of ["now", "later"]) {
    blocked(run, "EQZZZ_12M");
    blocked(run, "EQZZY_12M");
  }
});

test("a name from another layout cannot mask a change to a known layout", (t) => {
  const { start, record, blocked, drift } = registry(t);
  const other = { ...fresh, template: "incomeStatement_B", name: "OtherIncomeLine" };
  start("now");
  record("now", [fresh]);
  record("now", [other]);
  record("now", [{ ...other, name: fresh.name }]);
  assert.equal(drift("now"), 2);
  start("later");
  record("later", [{ ...other, name: fresh.name }]);
  assert.equal(drift("later"), 1);
  blocked("later", "EQZZZ_12M");
});

test("a duplicate's second name also quarantines another ID claiming that row", (t) => {
  const { start, record, blocked, drift } = registry(t);
  start("now");
  const alias = { ...fresh, name: "SecondaryLine" };
  record("now", [fresh, alias]);
  record("now", [{ ...alias, id: "EQZZY" }]);
  assert.equal(drift("now"), 2);
  start("later");
  for (const run of ["now", "later"]) {
    blocked(run, "EQZZZ_12M");
    blocked(run, "EQZZY_12M");
  }
});

const additions = [
  fresh,
  { ...fresh, template: "cashFlow_I", id: "EQZZY", name: "NewCashLine" },
  { ...fresh, template: "balanceSheet_N", id: "EQZZX", name: "NewBalanceLine", periods: ["12M", "3M"] },
  { ...fresh, template: "valuation", id: "EQZZW", name: "NewRatio", unit: "", periods: ["1M", "3M", "12M", "TTM"] },
];
const extensions = (keys: string[]) => keys.filter((key) => /^EQZZ[W-Z]_[69]M$/.test(key)).sort();
const expected = ["EQZZX_6M", "EQZZY_6M", "EQZZY_9M", "EQZZZ_6M", "EQZZZ_9M"];

test("exhaustive discovery schedules applicable extra periods once without expanding later full runs", (t) => {
  const { start, record } = registry(t);
  start("now", "exhaustive");
  assert.deepEqual(extensions(additions.flatMap((field) => record("now", [field]))), expected);
  assert.deepEqual(record("now", [fresh]), []);
  assert.deepEqual(extensions(start("later")), []);
});

test("an exhaustive snapshot extends statement IDs learned in an earlier full run", (t) => {
  const { start, record } = registry(t);
  start("now");
  assert.deepEqual(extensions(additions.flatMap((field) => record("now", [field]))), []);
  assert.deepEqual(extensions(start("later", "exhaustive")), expected);
});
