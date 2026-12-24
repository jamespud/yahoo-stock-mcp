// Standalone test processes only. A transport can bypass MockAgent or swallow a
// network error as a partial sync. Either way, opening a socket must fail the run.
import { Socket } from "node:net";
import { fetch, type MockAgent } from "undici";

// Use the same dispatcher as MockAgent even when Node bundles another Undici version.
export function useMockAgent(agent: MockAgent) {
  agent.disableNetConnect();
  globalThis.fetch = ((url: string, init?: Parameters<typeof fetch>[1]) =>
    fetch(url, { ...init, dispatcher: agent })) as typeof globalThis.fetch;
}

process.env.YAHOO_STOCK_MCP_PROXY_URL = "";
process.env.YAHOO_STOCK_MCP_REQUEST_DELAY_MS = "0";

Socket.prototype.connect = function (...args: any[]) {
  console.error((args[0]?.[0] ?? args[0])?.host, new Error("Unexpected socket in offline provider test"));
  process.exit(1);
};
