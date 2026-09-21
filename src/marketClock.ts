import { performance } from "node:perf_hooks";
import { config } from "./config.js";
import type { TimeSyncHealth } from "./types.js";

type ClockSample = {
  offsetMs: number;
  rttMs: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function median(values: number[]): number {
  const xs = [...values].sort((a, b) => a - b);
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 === 1 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function serverEpochMs(raw: string): number {
  let value: unknown = raw.trim();
  try {
    value = JSON.parse(raw);
  } catch {
    // The CLOB /time endpoint may also be returned as plain text.
  }

  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    value = obj.timestamp ?? obj.serverTime ?? obj.server_time ?? obj.time ?? obj.ts;
  }

  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`CLOB /time returned an invalid timestamp: ${raw.slice(0, 120)}`);
  }
  return n < 1e11 ? n * 1000 : n;
}

/**
 * Authoritative market clock.
 *
 * We estimate the workstation-to-Polymarket offset from the public CLOB /time
 * endpoint, then advance time with Node's monotonic performance clock. This
 * means a workstation whose wall clock is seconds (or minutes) wrong can still
 * make strategy decisions against Polymarket time.
 */
export class PolymarketClock {
  private anchorServerMs?: number;
  private anchorMonoMs?: number;
  private lastSyncMonoMs?: number;
  private lastSyncAtServerMs?: number;
  private offsetMs?: number;
  private rttMs?: number;
  private sampleCount = 0;
  private lastError?: string;

  nowMs(): number {
    if (this.anchorServerMs == null || this.anchorMonoMs == null) return Date.now();
    return this.anchorServerMs + (performance.now() - this.anchorMonoMs);
  }

  nowSec(): number {
    return this.nowMs() / 1000;
  }

  get status(): TimeSyncHealth {
    const syncAgeMs = this.lastSyncMonoMs == null
      ? undefined
      : Math.max(0, performance.now() - this.lastSyncMonoMs);
    const synced = this.anchorServerMs != null && this.anchorMonoMs != null;
    const healthy = Boolean(
      synced &&
      syncAgeMs != null &&
      syncAgeMs <= config.timeSyncMaxAgeMs &&
      this.rttMs != null &&
      this.rttMs <= config.timeSyncMaxRttMs,
    );

    return {
      source: "polymarket_clob",
      synced,
      healthy,
      serverNowMs: synced ? this.nowMs() : undefined,
      offsetMs: this.offsetMs,
      rttMs: this.rttMs,
      syncAgeMs,
      lastSyncAt: this.lastSyncAtServerMs == null
        ? undefined
        : new Date(this.lastSyncAtServerMs).toISOString(),
      sampleCount: this.sampleCount || undefined,
      error: this.lastError,
    };
  }

  async sync(): Promise<TimeSyncHealth> {
    const samples: ClockSample[] = [];
    let lastError: string | undefined;

    for (let i = 0; i < config.timeSyncSamples; i += 1) {
      const localStartMs = Date.now();
      const monoStartMs = performance.now();
      try {
        const url = new URL("/time", config.clobRest);
        const response = await fetch(url, {
          headers: { accept: "application/json, text/plain;q=0.9" },
          signal: AbortSignal.timeout(config.timeSyncRequestTimeoutMs),
          cache: "no-store",
        });
        const body = await response.text();
        const monoEndMs = performance.now();
        if (!response.ok) throw new Error(`CLOB /time HTTP ${response.status}`);

        const serverMs = serverEpochMs(body);
        const rttMs = Math.max(0, monoEndMs - monoStartMs);
        // Use the request midpoint. A static workstation clock error cancels
        // into offsetMs; RTT/2 bounds most network-delay uncertainty.
        const localMidMs = localStartMs + rttMs / 2;
        samples.push({ offsetMs: serverMs - localMidMs, rttMs });
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      if (i + 1 < config.timeSyncSamples) await sleep(40);
    }

    if (!samples.length) {
      this.lastError = lastError ?? "CLOB /time synchronization failed";
      throw new Error(this.lastError);
    }

    // Network asymmetry hurts clock estimates. Prefer the three lowest-RTT
    // samples and take their median instead of trusting a single request.
    const fastest = [...samples]
      .sort((a, b) => a.rttMs - b.rttMs)
      .slice(0, Math.min(3, samples.length));
    const offsetMs = median(fastest.map((x) => x.offsetMs));
    const rttMs = median(fastest.map((x) => x.rttMs));

    const anchorMonoMs = performance.now();
    const anchorServerMs = Date.now() + offsetMs;
    this.anchorServerMs = anchorServerMs;
    this.anchorMonoMs = anchorMonoMs;
    this.lastSyncMonoMs = anchorMonoMs;
    this.lastSyncAtServerMs = anchorServerMs;
    this.offsetMs = offsetMs;
    this.rttMs = rttMs;
    this.sampleCount = samples.length;
    this.lastError = samples.length < config.timeSyncSamples ? lastError : undefined;

    return this.status;
  }
}
