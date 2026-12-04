// Host-rewriting TCP-to-HTTP proxy in front of ClawRouter.
// ClawRouter binds 127.0.0.1 hard-coded and refuses any request whose Host
// header is not localhost/127.0.0.1/[::1] (local-guard in dist/index.js),
// and also rejects cross-site Origin / Sec-Fetch-Site: cross-site headers.
// Railway's healthchecker and external clients arrive with real Hosts,
// so rewrite those headers to loopback form before forwarding upstream.
//
// BlockRun ledger: this proxy is the spend point for every ClawRouter call
// (paywall llm_chat, A2A internal synthesis, direct internal calls). Each
// upstream response carrying an x-clawrouter-cost header is recorded in an
// append-only JSONL ledger on the volume, tagged by the caller's
// x-ledger-caller header (paywall | a2a | internal; default "unknown").
// GET /__ledger returns cumulative totals for the paywall admin dashboard;
// it requires x-internal-auth == INTERNAL_API_KEY and fails closed (404)
// when the key is unset or mismatched.
const http = require("http");
const fs = require("fs");
const path = require("path");

const EXTERNAL_PORT = parseInt(process.env.PORT || "8080", 10);
const INTERNAL_PORT = parseInt(process.env.INTERNAL_PORT || "8081", 10);
const UPSTREAM_HOST = "127.0.0.1";
const LEDGER_PATH =
  process.env.LEDGER_PATH ||
  path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH || "/root/.openclaw", "blockrun-ledger.jsonl");
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || "";

// --- ledger state (loaded once at boot, appended on each paid call) ---
const ledger = { spent: 0, calls: 0, since: null, byCaller: {} };
function ledgerAdd(cost, caller, ts) {
  ledger.spent += cost;
  ledger.calls += 1;
  if (ledger.since === null || ts < ledger.since) ledger.since = ts;
  const c = ledger.byCaller[caller] || (ledger.byCaller[caller] = { spent: 0, calls: 0 });
  c.spent += cost;
  c.calls += 1;
}
try {
  const raw = fs.readFileSync(LEDGER_PATH, "utf8");
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (Number.isFinite(e.cost) && e.cost > 0) ledgerAdd(e.cost, String(e.caller || "unknown"), Number(e.ts) || Date.now());
    } catch (_e) { /* skip torn line */ }
  }
  console.log(`[ledger] loaded ${ledger.calls} entries, $${ledger.spent.toFixed(6)} from ${LEDGER_PATH}`);
} catch (_e) {
  console.log(`[ledger] no ledger file yet at ${LEDGER_PATH} (starting empty)`);
}
function ledgerRecord(cost, caller) {
  const ts = Date.now();
  ledgerAdd(cost, caller, ts);
  try {
    fs.appendFileSync(LEDGER_PATH, JSON.stringify({ ts, cost, caller }) + "\n");
  } catch (err) {
    console.error(`[ledger] append failed: ${err.message}`);
  }
}

const server = http.createServer((req, res) => {
  // Ledger read endpoint (never forwarded upstream). Fail closed.
  if (req.method === "GET" && req.url === "/__ledger") {
    if (!INTERNAL_API_KEY || req.headers["x-internal-auth"] !== INTERNAL_API_KEY) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      spent: ledger.spent,
      calls: ledger.calls,
      since: ledger.since,
      byCaller: ledger.byCaller,
    }));
    return;
  }

  const callerRaw = String(req.headers["x-ledger-caller"] || "unknown").toLowerCase();
  const caller = ["paywall", "a2a", "internal"].includes(callerRaw) ? callerRaw : "unknown";

  const headers = { ...req.headers };
  headers.host = "localhost";
  // Neutralize cross-site browser-guard headers the local guard rejects.
  delete headers.origin;
  delete headers["sec-fetch-site"];
  delete headers["sec-fetch-mode"];
  delete headers.referer;
  // Internal tagging header: consumed here, not forwarded upstream.
  delete headers["x-ledger-caller"];
  delete headers["x-internal-auth"];

  const upstream = http.request(
    {
      host: UPSTREAM_HOST,
      port: INTERNAL_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (up) => {
      const cost = Number.parseFloat(up.headers["x-clawrouter-cost"]);
      if (Number.isFinite(cost) && cost > 0) ledgerRecord(cost, caller);
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    }
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ error: "upstream unavailable", details: err.message }));
  });
  req.pipe(upstream);
});

server.listen(EXTERNAL_PORT, "0.0.0.0", () => {
  console.log(`[proxy] 0.0.0.0:${EXTERNAL_PORT} -> ${UPSTREAM_HOST}:${INTERNAL_PORT} (Host rewritten to localhost)`);
});
