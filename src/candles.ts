import type { Candle, PriceTick, SideName } from "./types.js";

function clamp01(x: number): number { return Math.max(0, Math.min(1, x)); }

export function buildCandles(ticks: PriceTick[], intervalMs: number, maxCount = 80): Candle[] {
  if (!ticks.length) return [];
  const groups = new Map<number, PriceTick[]>();
  for (const tick of ticks) {
    const bucket = Math.floor(tick.tsMs / intervalMs) * intervalMs;
    const arr = groups.get(bucket) ?? [];
    arr.push(tick);
    groups.set(bucket, arr);
  }
  const starts = [...groups.keys()].sort((a, b) => a - b).slice(-maxCount);
  return starts.map((startMs) => {
    const arr = groups.get(startMs)!.slice().sort((a, b) => a.tsMs - b.tsMs);
    const open = arr[0].value;
    const close = arr[arr.length - 1].value;
    const high = Math.max(...arr.map((x) => x.value));
    const low = Math.min(...arr.map((x) => x.value));
    const body = Math.abs(close - open);
    const range = Math.max(1e-9, high - low);
    const upperWick = Math.max(0, high - Math.max(open, close));
    const lowerWick = Math.max(0, Math.min(open, close) - low);
    const bodyRatio = clamp01(body / range);
    const upperWickRatio = clamp01(upperWick / range);
    const lowerWickRatio = clamp01(lowerWick / range);
    const closeLocation = clamp01((close - low) / range);
    const direction: SideName | "Flat" = close > open ? "Up" : close < open ? "Down" : "Flat";

    let label = "neutral";
    if (bodyRatio <= 0.25 && upperWickRatio >= 0.20 && lowerWickRatio >= 0.20) label = "indecision";
    else if (lowerWick >= Math.max(body * 1.5, range * 0.35) && closeLocation >= 0.68) label = "bullish_rejection";
    else if (upperWick >= Math.max(body * 1.5, range * 0.35) && closeLocation <= 0.32) label = "bearish_rejection";
    else if (direction === "Up" && bodyRatio >= 0.62 && upperWickRatio <= 0.18) label = "strong_bullish";
    else if (direction === "Down" && bodyRatio >= 0.62 && lowerWickRatio <= 0.18) label = "strong_bearish";
    else if (direction === "Up") label = "bullish";
    else if (direction === "Down") label = "bearish";

    return {
      startMs,
      endMs: startMs + intervalMs,
      open, high, low, close,
      ticks: arr.length,
      direction,
      body, range,
      bodyRatio,
      upperWick, lowerWick,
      upperWickRatio, lowerWickRatio,
      closeLocation,
      label,
    };
  });
}

export function trendFromCandles(candles: Candle[], n = 4): SideName | "Flat" {
  const xs = candles.slice(-n);
  if (xs.length < 2) return "Flat";
  const first = xs[0].close;
  const last = xs[xs.length - 1].close;
  const delta = last - first;
  const ranges = xs.map((x) => x.range).filter((x) => x > 0);
  const typical = ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : 0;
  if (Math.abs(delta) < Math.max(0.02, typical * 0.15)) return "Flat";
  return delta > 0 ? "Up" : "Down";
}

export function structureLabel(candles: Candle[]): string {
  const xs = candles.slice(-4);
  if (xs.length < 3) return "insufficient";
  let hh = 0, hl = 0, lh = 0, ll = 0;
  for (let i = 1; i < xs.length; i += 1) {
    if (xs[i].high > xs[i - 1].high) hh += 1; else if (xs[i].high < xs[i - 1].high) lh += 1;
    if (xs[i].low > xs[i - 1].low) hl += 1; else if (xs[i].low < xs[i - 1].low) ll += 1;
  }
  if (hh >= 2 && hl >= 2) return "HH/HL bullish";
  if (lh >= 2 && ll >= 2) return "LH/LL bearish";
  if (hh >= 2 && ll >= 2) return "expanding/choppy";
  if (lh >= 2 && hl >= 2) return "compression";
  return "mixed";
}

export function signedBps(current: number, prior: number, side: SideName): number {
  const raw = prior > 0 ? ((current - prior) / prior) * 10_000 : 0;
  return side === "Up" ? raw : -raw;
}

export function realizedExpectedMoveUsd(rawTicks: PriceTick[], secondsRemaining: number): { expectedMoveUsd?: number; volBps?: number } {
  const ticks = rawTicks.slice(-90).slice().sort((a, b) => a.tsMs - b.tsMs);
  if (ticks.length < 12 || secondsRemaining <= 0) return {};
  const returns: number[] = [];
  let prior = ticks[0];
  for (let i = 1; i < ticks.length; i += 1) {
    const cur = ticks[i];
    const dt = Math.max(0.25, (cur.tsMs - prior.tsMs) / 1000);
    const r = Math.log(cur.value / prior.value) / Math.sqrt(dt);
    if (Number.isFinite(r)) returns.push(r);
    prior = cur;
  }
  if (returns.length < 8) return {};
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, returns.length - 1);
  const sigmaPerSqrtSec = Math.sqrt(Math.max(0, variance));
  const spot = ticks[ticks.length - 1].value;
  const expectedMoveUsd = spot * sigmaPerSqrtSec * Math.sqrt(secondsRemaining);
  const volBps = sigmaPerSqrtSec * 10_000;
  return { expectedMoveUsd, volBps };
}
