import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { alerts } from "./alerts.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { RuntimeStore } from "./runtimeStore.js";
import { SammyEngine } from "./engine.js";
import { writeEnv } from "./settings.js";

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
/** Settings changes must come from this dashboard as JSON: a cross-site form post cannot set that header without CORS. */
function readSettingsBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const origin = req.headers.origin;
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return reject(new Error("settings must be sent as JSON"));
    if (origin && new URL(origin).host !== req.headers.host) return reject(new Error("settings can only be changed from this dashboard"));
    let body = "";
    req.on("data", (chunk) => { body += chunk; if (body.length > 10_000) { reject(new Error("request too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(body)); } catch { reject(new Error("invalid JSON")); } });
  });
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
  // Paper-only pause: saved to .env (PAPER_PAUSED) so it survives a restart. Live is not affected.
  if ((url.pathname === "/api/control/paper-pause" || url.pathname === "/api/control/paper-resume") && req.method === "POST") {
    const paperPaused = url.pathname.endsWith("paper-pause");
    try { writeEnv({ PAPER_PAUSED: String(paperPaused) }); } catch (err) { console.error("[settings] could not save PAPER_PAUSED", err); }
    config.paperPaused = paperPaused;
    store.setPaperPaused(paperPaused);
    store.log({ action: paperPaused ? "PAPER_PAUSE" : "PAPER_RESUME", reason: paperPaused ? "operator paused new PAPER entries (live unaffected)" : "operator resumed paper entries", gate: "operator" });
    return sendJson(res, 200, { ok: true, paperPaused });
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
  if (url.pathname === "/api/live/sides" && req.method === "POST") {
    void readSettingsBody(req).then((body) => { const out = engine.updateLiveSides(body); sendJson(res, out.ok ? 200 : 400, out); })
      .catch((err) => sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err), changes: [] }));
    return;
  }
  if (url.pathname === "/api/watch/refresh" && req.method === "POST") {
    void readSettingsBody(req).then(() => { const out = engine.refreshWatchBrief(); sendJson(res, out.ok ? 200 : 409, out); })
      .catch((err) => sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err) }));
    return;
  }
  if (url.pathname === "/api/settings" && req.method === "GET") return sendJson(res, 200, engine.getSettings());
  if (url.pathname === "/api/settings" && req.method === "POST") {
    void readSettingsBody(req).then((body) => { const out = engine.updateSettings(body); sendJson(res, out.ok ? 200 : 400, out); })
      .catch((err) => sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err), changes: [] }));
    return;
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
  alerts.send(`💥 Engine stopped: ${err instanceof Error ? err.message : String(err)}. Restart the bot.`);
  store.log({ action: "FATAL", reason: err instanceof Error ? err.message : String(err), gate: "engine" });
  store.patch({ running: false });
});

// A crash still ends the process as before, but tries to tell the phone first.
for (const ev of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(ev, (err: unknown) => {
    console.error(`[${ev}]`, err);
    alerts.send(`💥 Bot crashed (${ev}): ${err instanceof Error ? err.message : String(err)}. Restart it.`);
    void alerts.flush(4_000).finally(() => process.exit(1));
  });
}
process.on("SIGINT", () => { alerts.send("⏹ Stopped (Ctrl+C)."); engine.stop(); void alerts.flush(2_000).finally(() => server.close(() => process.exit(0))); });
process.on("SIGTERM", () => { engine.stop(); server.close(() => process.exit(0)); });
