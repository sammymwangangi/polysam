import test from "node:test";
import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { createGunzip, gunzipSync } from "node:zlib";
import { DashboardStream, acceptsGzip, sendDashboardSnapshot } from "../src/dashboardStream.js";
// The browser reducer is a dependency-free ES module, used directly here.
// @ts-expect-error JavaScript browser modules are outside the TypeScript build.
import { applyDashboardPacket } from "../public/dashboard-state.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) { assert.ok(Date.now() < deadline, "Timed out waiting for a flushed frame"); await sleep(5); }
}

async function fixture() {
  let state = { sequence: 0, history: Array.from({ length: 160 }, (_, i) => ({
    id: i, reason: "Recorded closed trade; immutable history. ".repeat(30), pnl: i / 10,
  })) };
  let reads = 0;
  const stream = new DashboardStream(() => { reads++; return state; }, { intervalMs: 40, heartbeatMs: 250 });
  const server = http.createServer((req, res) => {
    if (req.url === "/snapshot") sendDashboardSnapshot(req, res, state);
    else stream.add(req, res, { patches: req.url?.includes("patches=1") });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port, stream, state: () => state, reads: () => reads,
    change(sequence: number) { state = { ...state, sequence }; stream.changed(); },
    async close() { stream.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

async function connect(port: number, gzip: boolean, patches = false) {
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: patches ? "/events?patches=1" : "/events",
      headers: gzip ? { "accept-encoding": "gzip" } : {} }, resolve);
    request.on("error", reject);
  });
  let text = "", bytes = 0;
  response.on("data", (chunk: Buffer) => { bytes += chunk.length; });
  const decoded = gzip ? response.pipe(createGunzip()) : response;
  decoded.setEncoding("utf8");
  decoded.on("data", (chunk: string) => { text += chunk; });
  // A deliberately closed SSE stream has no gzip trailer.
  decoded.on("error", () => {});
  return { response, bytes: () => bytes, text: () => text,
    frames: () => text.split("\n\n").slice(0, -1).filter((frame) => frame.startsWith("data: ")).map((frame) => JSON.parse(frame.slice(6))),
    close() { response.destroy(); decoded.destroy(); },
  };
}

test("gzip negotiation respects explicit refusal, quality and wildcard", () => {
  for (const header of [undefined, "identity", "gzip;q=0", "gzip;q=0, *;q=1", "gzip;q=invalid"]) assert.equal(acceptsGzip(header), false);
  for (const header of ["gzip, deflate, br", "GZIP ; q=0.5", "*;q=0.2"]) assert.equal(acceptsGzip(header), true);
});

test("negotiated patches omit unchanged history and reconstruct the exact current snapshot", async () => {
  const f = await fixture();
  const client = await connect(f.port, true, true);
  try {
    await until(() => client.frames().length === 1);
    let state = applyDashboardPacket(undefined, client.frames()[0]);
    assert.deepEqual(state.snapshot, f.state());
    f.change(5);
    await until(() => client.frames().length === 2);
    const patch = client.frames()[1];
    assert.equal(patch.kind, "patch");
    assert.deepEqual(patch.changes, { sequence: 5 });
    assert.deepEqual(patch.removed, []);
    assert.ok(JSON.stringify(patch).length < 150);
    state = applyDashboardPacket(state, patch);
    assert.deepEqual(state.snapshot, f.state());
  } finally { client.close(); await f.close(); }
});

test("patch reducer removes disappeared positions, resynchronizes on reconnect, and rejects missing frames", () => {
  let state = applyDashboardPacket(undefined, { kind: "snapshot", sequence: 1,
    snapshot: { openPosition: { shares: 3 }, history: [1, 2], paused: false } });
  state = applyDashboardPacket(state, { kind: "patch", sequence: 2, changes: { paused: true }, removed: ["openPosition"] });
  assert.deepEqual(state.snapshot, { history: [1, 2], paused: true });
  assert.throws(() => applyDashboardPacket(state, { kind: "patch", sequence: 4, changes: {}, removed: [] }));
  assert.throws(() => applyDashboardPacket(undefined, { kind: "patch", sequence: 2, changes: {}, removed: [] }));
  assert.throws(() => applyDashboardPacket(state, { kind: "patch", sequence: 3, changes: null, removed: [] }));
  state = applyDashboardPacket(state, { kind: "snapshot", sequence: 1, snapshot: { paused: false } });
  assert.deepEqual(state.snapshot, { paused: false });
});

test("patch encoding includes removed fields and slow patch clients skip intermediate states safely", async () => {
  let value: { count: number; openPosition?: { shares: number } } = { count: 0, openPosition: { shares: 3 } };
  const stream = new DashboardStream(() => value, { intervalMs: 15 });
  class SlowResponse extends Writable {
    chunks: string[] = [];
    callbacks: Array<() => void> = [];
    constructor() { super({ highWaterMark: 16 }); }
    writeHead() { return this; }
    flushHeaders() {}
    _write(chunk: Buffer, _encoding: string, callback: () => void) { this.chunks.push(chunk.toString()); this.callbacks.push(callback); }
  }
  const response = new SlowResponse();
  try {
    stream.add({ headers: {} } as IncomingMessage, response as unknown as ServerResponse, { patches: true });
    for (let count = 1; count <= 20; count++) { value = { count }; stream.changed(); }
    await sleep(40);
    assert.equal(response.chunks.length, 1);
    response.callbacks.shift()?.();
    await until(() => response.chunks.length === 2);
    const first = JSON.parse(response.chunks[0].slice(6));
    const second = JSON.parse(response.chunks[1].slice(6));
    assert.deepEqual(second.removed, ["openPosition"]);
    assert.equal(second.sequence, 2);
    assert.deepEqual(applyDashboardPacket(applyDashboardPacket(undefined, first), second).snapshot, value);
  } finally { stream.close(); }
});

test("compressed SSE flushes immediately, coalesces bursts and preserves the full snapshot", async () => {
  const f = await fixture();
  const client = await connect(f.port, true);
  try {
    assert.equal(client.response.headers["content-encoding"], "gzip");
    await until(() => client.frames().length === 1);
    assert.deepEqual(client.frames()[0], f.state());
    for (let n = 1; n <= 100; n++) f.change(n);
    await until(() => client.frames().length === 2);
    assert.deepEqual(client.frames()[1], f.state());
    assert.equal(client.frames()[1].sequence, 100);
    await sleep(85);
    assert.equal(client.frames().length, 2, "unchanged full snapshots must not repeat");
    assert.ok(client.bytes() < Buffer.byteLength(client.text()) * 0.1, "representative history should compress by over 90%");
  } finally { client.close(); await f.close(); }
});

test("plain clients retain EventSource framing and idle heartbeats carry no snapshot", async () => {
  const f = await fixture();
  const client = await connect(f.port, false);
  try {
    assert.equal(client.response.headers["content-encoding"], undefined);
    await until(() => client.frames().length === 1);
    assert.deepEqual(client.frames()[0], f.state());
    await until(() => client.text().includes(": heartbeat\n\n"));
    assert.equal(client.frames().length, 1);
  } finally { client.close(); await f.close(); }
});

test("reconnecting gets current state and absent clients cause no serialization", async () => {
  const f = await fixture();
  try {
    f.change(1); await sleep(60); assert.equal(f.reads(), 0);
    const first = await connect(f.port, true);
    await until(() => first.frames().length === 1); first.close(); await sleep(20);
    const reads = f.reads(); f.change(7); await sleep(60); assert.equal(f.reads(), reads);
    const second = await connect(f.port, true);
    try { await until(() => second.frames().length === 1); assert.deepEqual(second.frames()[0], f.state()); }
    finally { second.close(); }
  } finally { await f.close(); }
});

test("one-shot JSON snapshots negotiate compression without changing their contents", async () => {
  const f = await fixture();
  try {
    for (const encoding of ["gzip", "gzip;q=0"]) {
      const response = await new Promise<http.IncomingMessage>((resolve) => http.get({ host: "127.0.0.1", port: f.port,
        path: "/snapshot", headers: { "accept-encoding": encoding } }, resolve));
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      assert.equal(response.headers["content-encoding"], encoding === "gzip" ? "gzip" : undefined);
      assert.equal(Number(response.headers["content-length"]), raw.length);
      assert.deepEqual(JSON.parse((encoding === "gzip" ? gunzipSync(raw) : raw).toString()), f.state());
    }
  } finally { await f.close(); }
});

test("a blocked client queues no intermediate snapshots and receives the latest state after drain", async () => {
  class SlowResponse extends Writable {
    chunks: string[] = [];
    callbacks: Array<() => void> = [];
    constructor() { super({ highWaterMark: 16 }); }
    writeHead() { return this; }
    flushHeaders() {}
    _write(chunk: Buffer, _encoding: string, callback: () => void) { this.chunks.push(chunk.toString()); this.callbacks.push(callback); }
    release() { this.callbacks.shift()?.(); }
  }
  let sequence = 0, reads = 0;
  const stream = new DashboardStream(() => { reads++; return { sequence, history: "x".repeat(1000) }; }, { intervalMs: 15 });
  const response = new SlowResponse();
  try {
    stream.add({ headers: {} } as IncomingMessage, response as unknown as ServerResponse);
    for (sequence = 1; sequence <= 1000; sequence++) stream.changed();
    sequence = 1000;
    await sleep(60);
    assert.equal(response.chunks.length, 1); assert.equal(reads, 1);
    response.release();
    await until(() => response.chunks.length === 2);
    assert.equal(JSON.parse(response.chunks[1].slice(6)).sequence, 1000);
    assert.equal(reads, 2);
  } finally { stream.close(); }
});
