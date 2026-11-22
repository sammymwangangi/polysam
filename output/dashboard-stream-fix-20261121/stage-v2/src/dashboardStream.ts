import type { IncomingMessage, ServerResponse } from "node:http";
import { createGzip, gzipSync, constants, type Gzip } from "node:zlib";

/** Negotiate gzip without overriding an explicit gzip;q=0 preference. */
export function acceptsGzip(header: string | undefined): boolean {
  const entries = (header ?? "").toLowerCase().split(",").map((part) => {
    const [name, ...parameters] = part.trim().split(";");
    const q = parameters.find((parameter) => parameter.trim().startsWith("q="));
    const quality = q === undefined ? 1 : Number(q.trim().slice(2));
    return { name: name.trim(), quality: Number.isFinite(quality) ? quality : 0 };
  });
  return ((entries.find((entry) => entry.name === "gzip")
    ?? entries.find((entry) => entry.name === "*"))?.quality ?? 0) > 0;
}

/** The one-shot snapshot uses the same schema as the event stream. */
export function sendDashboardSnapshot(req: IncomingMessage, res: ServerResponse, snapshot: unknown): void {
  const compressed = acceptsGzip(req.headers["accept-encoding"]);
  const json = JSON.stringify(snapshot);
  const body = compressed ? gzipSync(json, { level: constants.Z_BEST_SPEED }) : Buffer.from(json);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    vary: "Accept-Encoding", "content-length": body.length,
    ...(compressed ? { "content-encoding": "gzip" } : {}),
  });
  res.end(body);
}

type Client = {
  response: ServerResponse;
  gzip?: Gzip;
  version: number;
  sentAt: number;
  writing: boolean;
  patches: boolean;
  sequence: number;
  previous?: Map<string, string>;
};

type EncodedSnapshot = { json: string; fields: Map<string, string> };
function encodeSnapshot(snapshot: unknown): EncodedSnapshot {
  const fields = new Map<string, string>();
  for (const [name, value] of Object.entries(snapshot as object)) {
    const encoded = JSON.stringify(value);
    if (encoded !== undefined) fields.set(name, encoded);
  }
  return { json: JSON.stringify(snapshot), fields };
}

/** Display transport only: engine updates and control requests remain independent. */
export class DashboardStream<T> {
  private clients = new Set<Client>();
  private version = 0;
  private timer: ReturnType<typeof setInterval>;
  private heartbeatMs: number;

  constructor(private snapshot: () => T, options: { intervalMs?: number; heartbeatMs?: number } = {}) {
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.timer = setInterval(() => this.flush(), options.intervalMs ?? 1_000);
    this.timer.unref();
  }

  changed(): void { this.version++; }

  add(req: IncomingMessage, response: ServerResponse, options: { patches?: boolean } = {}): void {
    const compressed = acceptsGzip(req.headers["accept-encoding"]);
    response.writeHead(200, {
      "content-type": "text/event-stream", "cache-control": "no-cache, no-transform",
      connection: "keep-alive", "x-accel-buffering": "no", vary: "Accept-Encoding",
      ...(compressed ? { "content-encoding": "gzip" } : {}),
    });
    const client: Client = { response, version: -1, sentAt: 0, writing: false,
      patches: options.patches ?? false, sequence: 0 };
    response.on("error", () => this.remove(client));
    response.on("close", () => this.remove(client));
    if (compressed) {
      // Flush every frame so EventSource can decode it immediately, rather than
      // waiting for gzip's usual buffer to fill. Keep the dictionary across frames.
      client.gzip = createGzip({ level: constants.Z_BEST_SPEED, flush: constants.Z_SYNC_FLUSH });
      client.gzip.on("error", () => this.remove(client));
      client.gzip.pipe(response);
    }
    response.flushHeaders();
    this.clients.add(client);
    this.write(client, this.frame(client, encodeSnapshot(this.snapshot())), this.version);
  }

  private frame(client: Client, snapshot: EncodedSnapshot): string {
    if (!client.patches) return `data: ${snapshot.json}\n\n`;
    const sequence = ++client.sequence;
    let packet: string;
    if (!client.previous) {
      packet = `{"kind":"snapshot","sequence":${sequence},"snapshot":${snapshot.json}}`;
    } else {
      const changed = [...snapshot.fields].filter(([key, value]) => client.previous!.get(key) !== value)
        .map(([key, value]) => `${JSON.stringify(key)}:${value}`);
      const removed = [...client.previous.keys()].filter((key) => !snapshot.fields.has(key));
      packet = `{"kind":"patch","sequence":${sequence},"changes":{${changed.join(",")}},"removed":${JSON.stringify(removed)}}`;
    }
    client.previous = snapshot.fields;
    return `data: ${packet}\n\n`;
  }

  private remove(client: Client): void {
    this.clients.delete(client);
    client.gzip?.destroy();
    client.response.destroy();
  }

  private ready(client: Client): boolean {
    const stream = client.gzip ?? client.response;
    // Drop intermediate display states under backpressure. At most one pending
    // frame per client; once drained, the next tick sends the latest snapshot.
    return !client.writing && !stream.destroyed && !stream.writableEnded
      && !stream.writableNeedDrain && !client.response.writableNeedDrain
      && stream.writableLength + client.response.writableLength < 512 * 1024
      && (!client.gzip || client.gzip.readableLength < 512 * 1024);
  }

  private write(client: Client, frame: string, version: number): void {
    try {
      client.writing = true;
      client.version = version;
      client.sentAt = Date.now();
      (client.gzip ?? client.response).write(frame, () => { client.writing = false; });
    } catch { this.remove(client); }
  }

  private flush(): void {
    let snapshot: EncodedSnapshot | undefined;
    for (const client of this.clients) {
      if (!this.ready(client)) continue;
      if (client.version !== this.version) {
        snapshot ??= encodeSnapshot(this.snapshot());
        this.write(client, this.frame(client, snapshot), this.version);
      } else if (Date.now() - client.sentAt >= this.heartbeatMs) {
        this.write(client, ": heartbeat\n\n", client.version);
      }
    }
  }

  close(): void {
    clearInterval(this.timer);
    for (const client of this.clients) this.remove(client);
  }
}
