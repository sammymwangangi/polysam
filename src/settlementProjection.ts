import type { PriceTick } from "./types.js";

/**
 * Projects where the settling 60s TWAP will land, from the Chainlink spot that feeds it.
 *
 * The 5m markets appear to settle on the 60s TWAP at expiry vs the 60s TWAP at open. The live
 * TWAP describes the *previous* minute, so near expiry it lags the price that will actually
 * settle the market. Within the final 60s, part of the settling average is already fixed by
 * observed Chainlink prices; only the remaining seconds are uncertain.
 *
 * Observation-only for now: logged on every tick so it can be validated against outcomes
 * before any entry gate depends on it.
 */
export const SETTLEMENT_TWAP_WINDOW_MS = 60_000;
/**
 * The TWAP stamped t averages the 1s Chainlink prices in [t - LAG - 60s, t - LAG). Measured live
 * against crypto_prices_twap_sixty on 2026-10-03 (mean abs error under half a cent at this lag).
 */
export const SETTLEMENT_TWAP_LAG_MS = 2_000;
const SIGMA_LOOKBACK_MS = 120_000;
const MIN_SIGMA_SAMPLES = 20;

export interface SettlementProjection {
  /** Latest Chainlink ETH/USD spot and its age against the market clock. */
  chainlinkSpot: number;
  chainlinkAgeMs: number;
  /** Mean of 1s Chainlink prices in the 60s ending at the latest TWAP tick; compare with that tick to validate the model. */
  reconstructedTwap60?: number;
  reconstructedTwapAtMs?: number;
  reconstructedTwapSamples?: number;
  /** Seconds of the settling window already observed, and their mean. */
  knownSeconds: number;
  knownMean?: number;
  /** Projected settling TWAP: observed part + current spot for the seconds still to come. */
  projected: number;
  /** projected - strike; positive favours Up. */
  marginUsd: number;
  /** Chainlink 1s volatility, $ per sqrt(second). */
  sigmaPerSqrtSec?: number;
  /** Standard deviation of the final TWAP around `projected`, from the unobserved seconds. */
  stdUsd?: number;
  /** marginUsd / stdUsd. */
  z?: number;
  /** Model probability that Up settles in the money: Phi(z). Compare with the Up ask. */
  probUp?: number;
}

/** Last Chainlink price per whole second, ascending. */
function perSecond(ticks: PriceTick[]): { sec: number; value: number }[] {
  const bySec = new Map<number, number>();
  for (const t of ticks) if (t.source === "chainlink_spot") bySec.set(Math.floor(t.tsMs / 1000) * 1000, t.value);
  return [...bySec.entries()].sort((a, b) => a[0] - b[0]).map(([sec, value]) => ({ sec, value }));
}

function mean(xs: number[]): number | undefined {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : undefined;
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf approximation, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Random-walk volatility of 1s Chainlink prices over the lookback, gap-normalised, in $/sqrt(s). */
export function chainlinkSigma(points: { sec: number; value: number }[], nowMs: number): number | undefined {
  const recent = points.filter((p) => p.sec >= nowMs - SIGMA_LOOKBACK_MS);
  const scaled: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const dt = (recent[i].sec - recent[i - 1].sec) / 1000;
    if (dt > 0 && dt <= 5) scaled.push((recent[i].value - recent[i - 1].value) / Math.sqrt(dt));
  }
  if (scaled.length < MIN_SIGMA_SAMPLES) return undefined;
  const m = mean(scaled)!;
  return Math.sqrt(scaled.reduce((s, x) => s + (x - m) ** 2, 0) / (scaled.length - 1));
}

/**
 * Variance multiplier (in sigma^2 units) of the final 60s average for `remainingSec` to go:
 * any time before the window opens adds a full random-walk drift; the f unobserved 1s samples
 * of the window contribute sum(k^2, k=1..f) / 60^2 (each step moves every later sample).
 */
export function finalTwapVarianceFactor(remainingSec: number): number {
  const windowSec = SETTLEMENT_TWAP_WINDOW_MS / 1000;
  const r = Math.max(0, remainingSec);
  const f = Math.min(r, windowSec);
  return Math.max(0, r - windowSec) + (f * (f + 1) * (2 * f + 1)) / 6 / windowSec ** 2;
}

export function projectSettlement(input: {
  chainlinkTicks: PriceTick[];
  strike: number;
  endMs: number;
  nowMs: number;
  latestTwap?: PriceTick;
}): SettlementProjection | undefined {
  const points = perSecond(input.chainlinkTicks);
  const last = points.at(-1);
  if (!last) return undefined;

  // Settling window: 1s samples in [windowStart, windowEnd).
  const windowEnd = input.endMs - SETTLEMENT_TWAP_LAG_MS;
  const windowStart = windowEnd - SETTLEMENT_TWAP_WINDOW_MS;
  const known = points.filter((p) => p.sec >= windowStart && p.sec < windowEnd && p.sec <= input.nowMs);
  const knownMean = mean(known.map((p) => p.value));
  // Window samples after the newest observed price; the live spot stands in for each of them.
  const windowSec = SETTLEMENT_TWAP_WINDOW_MS / 1000;
  const futureSec = Math.min(windowSec, Math.max(0, (windowEnd - Math.max(last.sec + 1000, windowStart)) / 1000));
  const projected = knownMean == null
    ? last.value
    : (knownMean * (windowSec - futureSec) + last.value * futureSec) / windowSec;
  const marginUsd = projected - input.strike;

  const sigma = chainlinkSigma(points, input.nowMs);
  // 1s steps from the newest observation to the last sample in the window.
  const stepsToWindowEnd = Math.max(0, (windowEnd - last.sec) / 1000 - 1);
  const stdUsd = sigma == null ? undefined : sigma * Math.sqrt(finalTwapVarianceFactor(stepsToWindowEnd));
  const z = stdUsd ? marginUsd / stdUsd : undefined;

  let reconstructed: Pick<SettlementProjection, "reconstructedTwap60" | "reconstructedTwapAtMs" | "reconstructedTwapSamples"> = {};
  if (input.latestTwap) {
    const at = input.latestTwap.tsMs - SETTLEMENT_TWAP_LAG_MS;
    const win = points.filter((p) => p.sec >= at - SETTLEMENT_TWAP_WINDOW_MS && p.sec < at);
    if (win.length) reconstructed = { reconstructedTwap60: mean(win.map((p) => p.value)), reconstructedTwapAtMs: input.latestTwap.tsMs, reconstructedTwapSamples: win.length };
  }

  return {
    chainlinkSpot: last.value,
    chainlinkAgeMs: input.nowMs - last.sec,
    ...reconstructed,
    knownSeconds: known.length,
    knownMean,
    projected,
    marginUsd,
    sigmaPerSqrtSec: sigma,
    stdUsd,
    z,
    probUp: z == null ? undefined : normalCdf(z),
  };
}
