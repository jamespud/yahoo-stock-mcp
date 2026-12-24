// Load before config so an inherited proxy or .env cannot redirect test traffic.
import { Socket } from "node:net";
import { setGlobalDispatcher, type MockAgent } from "undici";

process.env.YAHOO_STOCK_MCP_PROXY_URL = "";
process.env.YAHOO_STOCK_MCP_REQUEST_DELAY_MS = "0";

// Standalone mock test processes only. A transport can bypass MockAgent or
// swallow a network error as a partial sync. Either must fail the run.
export function useMockAgent(agent: MockAgent) {
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  Socket.prototype.connect = function () {
    console.error(new Error("Unexpected socket in offline provider test"));
    process.exit(1);
  };
}
