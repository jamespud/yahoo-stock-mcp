import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const runtime = fileURLToPath(new URL("../../quant/", import.meta.url));
const moduleArgs = ["-P", "-m", "stock_quant.public_data"];

function launch(sync: boolean) {
  const local = join(runtime, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const python = process.env.YAHOO_STOCK_MCP_PYTHON ||
    (existsSync(local) ? local : process.platform === "win32" ? "python" : "python3");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONPATH: [join(runtime, "src"), process.env.PYTHONPATH].filter(Boolean).join(delimiter),
  };
  if (!sync) delete env.SEC_USER_AGENT;
  return { python, env };
}

// Only an explicit local CLI command can write or download data.
export async function publicDataCli(args: string[]): Promise<number> {
  const { python, env } = launch(args[0] === "sync");
  return new Promise((resolve, reject) => {
    const child = spawn(python, [...moduleArgs, ...args], { env, stdio: "inherit", shell: false });
    child.on("error", reject);
    child.on("close", code => resolve(code ?? 1));
  });
}

const run = promisify(execFile);
let activeReads = 0;
export async function readPublicData(directory: string, command: "catalog" | "query", request: object) {
  const { python, env } = launch(false);
  const args = [...moduleArgs, command, directory, "--request", JSON.stringify(request)];
  if (activeReads >= 2) throw new Error("Public data readers busy. Retry later.");
  activeReads++;
  try {
    const { stdout } = await run(python, args, { env, timeout: 30_000, maxBuffer: 2_000_000 });
    return JSON.parse(stdout);
  } catch (error) {
    // Do not echo process arguments, environment or traceback to the MCP client.
    const { stderr, code } = error as { stderr?: string; code?: string };
    const reason = stderr?.split("error: ").at(-1)?.trim();
    if (stderr?.includes(": error: ") && reason) throw new Error(reason.slice(0, 200));
    if (code === "ENOENT") throw new Error("Set YAHOO_STOCK_MCP_PYTHON to a Python executable");
    throw new Error("Public data read failed. Check the snapshot directory, Python dependencies and page size.");
  } finally {
    activeReads--;
  }
}
