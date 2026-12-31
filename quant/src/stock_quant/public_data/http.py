import json
import os
import re
import subprocess

SEC_ORIGINS = ("https://data.sec.gov/", "https://www.sec.gov/Archives/edgar/data/")
AGENT = "yahoo-stock-mcp/0.6.0 (+https://github.com/jamespud/yahoo-stock-mcp/issues)"
FRED = "FEDFUNDS DGS3MO DGS2 DGS10 T10Y2Y T10Y3M CPIAUCSL CPILFESL PCEPI UNRATE PAYEMS ICSA M2SL WALCL BAMLH0A0HYM2 NFCI"
CBOE = "VIX VIX9D VIX3M VIX6M VIX1Y VVIX SKEW VXN RVX GVZ OVX"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def get(url, *, payload=None, sec=False, response_info=None):
    require(not sec or url.startswith(SEC_ORIGINS), "unexpected SEC origin")
    agent = os.getenv("SEC_USER_AGENT", "") if sec else AGENT
    require(agent and agent.isascii() and agent.isprintable(), "missing or invalid SEC_USER_AGENT")
    env = dict(os.environ, https_proxy=os.getenv("YAHOO_STOCK_MCP_PROXY_URL", ""),
               all_proxy="", no_proxy="")
    for key in ("HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SEC_USER_AGENT"):
        env.pop(key, None)
    trailer = "%{http_code}" if response_info is None else "\n%header{record-total}\n%{http_code}"
    args = ["curl", "-qs", "--proto", "=https", "--max-time", "90", "--compressed",
            "--max-filesize", "32000000", "-w", trailer, "-H", "@-"]
    if payload:
        args += ["-H", "Accept: application/json", "-H", "Content-Type: application/json",
                 "--data", json.dumps(payload)]
    # Keep the contact address out of curl's process arguments.
    result = subprocess.run([*args, url], env=env, stdout=subprocess.PIPE,
                            input=f"User-Agent: {agent}\n".encode("ascii"))
    require(result.returncode == 0, f"curl exit {result.returncode}")
    body, status = result.stdout[:-3], result.stdout[-3:].decode()
    if status != "200":
        title = re.search(rb"<title>([^<]{1,120})</title>", body, re.I)
        raise ValueError(f"HTTP {status} " + (title[1].decode(errors="replace") if title else ""))
    if response_info is not None:
        body, total, _ = body.rsplit(b"\n", 2)
        require(total.isdigit(), "missing FINRA record-total (requires curl 7.84+)")
        response_info["record_total"] = int(total)
    return body
