import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { RuntimeStore } from "./runtimeStore.js";
import { SammyEngine } from "./engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "../public");
const store = new RuntimeStore();
const engine = new SammyEngine(store);

const clients = new Set<ServerResponse>();
store.subscribe((snapshot) => {
  const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
  for (const client of clients) {
    try { client.write(payload); } catch { clients.delete(client); }
  }
});

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}
function serveFile(res: ServerResponse, filename: string, type: string) {
  const file = path.join(publicDir, filename);
  if (!fs.existsSync(file)) { res.writeHead(404); res.end("Not found"); return; }
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname === "/api/snapshot" && req.method === "GET") return sendJson(res, 200, store.snapshot());
  if (url.pathname === "/api/account" && req.method === "GET") return sendJson(res, 200, store.snapshot().realAccount);
  if (url.pathname === "/api/events" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(`data: ${JSON.stringify(store.snapshot())}\n\n`);
    clients.add(res); req.on("close", () => clients.delete(res)); return;
  }
  if (url.pathname === "/api/control/pause" && req.method === "POST") {
    store.setPaused(true); store.log({ action: "PAUSE", reason: "operator paused new entries", gate: "operator" });
    return sendJson(res, 200, { ok: true, paused: true });
  }
  if (url.pathname === "/api/control/resume" && req.method === "POST") {
    store.setPaused(false); store.log({ action: "RESUME", reason: "operator resumed new entries", gate: "operator" });
    return sendJson(res, 200, { ok: true, paused: false });
  }
  if (url.pathname === "/api/live/arm" && req.method === "POST") {
    void engine.armLive().then((out) => sendJson(res, out.ok ? 200 : 409, out)); return;
  }
  if (url.pathname === "/api/live/disarm" && req.method === "POST") return sendJson(res, 200, engine.disarmLive());
  if (url.pathname === "/api/live/kill" && req.method === "POST") return sendJson(res, 200, engine.killLive());
  if (url.pathname === "/api/live/reset-kill" && req.method === "POST") return sendJson(res, 200, engine.resetLiveKill());
  if (url.pathname === "/api/live/flatten" && req.method === "POST") {
    void engine.flattenLive().then((out) => sendJson(res, out.ok ? 200 : 409, out)); return;
  }
  if (url.pathname === "/health") {
    const snap = store.snapshot();
    return sendJson(res, 200, {
      ok: true,
      version: "0.9.1",
      mode: "paper+twin",
      realAccountMode: config.realAccountMode,
      liveOrdersEnabled: config.realAccountMode === "live" && config.liveTradingEnabled,
      liveArmed: snap.livePilot.armed,
      liveKillSwitch: snap.livePilot.killSwitch,
      timeSync: snap.timeSync,
    });
  }
  if (url.pathname === "/styles.css") return serveFile(res, "styles.css", "text/css; charset=utf-8");
  if (url.pathname === "/app.js") return serveFile(res, "app.js", "text/javascript; charset=utf-8");
  if (url.pathname === "/" || url.pathname === "/index.html") return serveFile(res, "index.html", "text/html; charset=utf-8");
  res.writeHead(404); res.end("Not found");
});

server.listen(config.dashboardPort, config.dashboardHost, () => console.log(`[ui] SAMMY v0.9 operator console at http://${config.dashboardHost}:${config.dashboardPort}`));

engine.start().catch((err) => {
  console.error(err);
  store.log({ action: "FATAL", reason: err instanceof Error ? err.message : String(err), gate: "engine" });
  store.patch({ running: false });
});

process.on("SIGINT", () => { engine.stop(); server.close(() => process.exit(0)); });
process.on("SIGTERM", () => { engine.stop(); server.close(() => process.exit(0)); });
