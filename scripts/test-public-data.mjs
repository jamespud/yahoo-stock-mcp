import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = mkdtempSync(resolve(tmpdir(), "public-data-"));
const cli = resolve("dist/cli.js");
const python = process.env.YAHOO_STOCK_MCP_PYTHON ||
  resolve("quant/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const env = {
  ...process.env, QUANT_ENABLED: "0", YAHOO_STOCK_MCP_PYTHON: python,
  YAHOO_STOCK_MCP_PUBLIC_DATA_DIR: root, YAHOO_STOCK_MCP_SQLITE_PATH: resolve(root, "test.db"),
};
const client = new Client({ name: "public-data-test", version: "1" });
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });

try {
  execFileSync(python, ["-c", String.raw`
import sys
from pathlib import Path
from stock_quant.public_data import capture
from stock_quant.public_data.snapshot import sync
capture.get = lambda *a, **kw: b"observation_date,UNRATE_20200615\n2020-04-01,14.7\n2020-05-01,13.2\n"
sync(Path(sys.argv[1]), dict(datasets=["alfred"], vintages=["2020-06-15"], series=["UNRATE"],
    ciks=[], volumes=[], settlements=[], years=[], through="2020-06-15"))
`, resolve(root, "example")], { env: { ...env, PYTHONPATH: resolve("quant/src") } });
  run("public-data", "verify", resolve(root, "example"));
  const catalog = JSON.parse(run("public-data", "catalog", root));
  assert.equal(catalog.rows[0].rows, 2);
  run("db:init");
  const defaults = new Client({ name: "default-tools-test", version: "1" });
  try {
    await defaults.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "server"], env: { ...env, YAHOO_STOCK_MCP_PUBLIC_DATA_DIR: "" },
    }));
    const before = (await defaults.listTools()).tools.map(t => t.name);
    for (const name of ["sync_provider", "get_provider_data", "get_yahoo_details", "compare_providers"]) {
      assert(before.includes(name), name);
    }
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "server"], env }));
    const after = (await client.listTools()).tools.map(t => t.name);
    assert.deepEqual(after.sort(), [...before, "list_public_data", "get_public_data"].sort());
  } finally {
    await defaults.close();
  }
  const list = await client.callTool({ name: "list_public_data", arguments: {} });
  assert.deepEqual(JSON.parse(list.content[0].text), catalog);
  const request = { snapshot: "example", dataset: "alfred", asOf: "2020-06-15", limit: 1 };
  const query = args => client.callTool({ name: "get_public_data", arguments: args });
  const burst = await Promise.all([query(request), query(request), query(request)]);
  assert.equal(burst.filter(r => !r.isError).length, 2);
  assert.match(burst.find(r => r.isError).content[0].text, /busy/);
  const page = JSON.parse((await query(request)).content[0].text);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.rows[0].value, 13.2);
  assert.equal((await query({ ...request, snapshot: "../example" })).isError, true);
  console.log("Public data CLI and MCP tests passed");
} finally {
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
