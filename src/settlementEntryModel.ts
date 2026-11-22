import { SETTLEMENT_TWAP_LAG_MS, SETTLEMENT_TWAP_WINDOW_MS, type SettlementProjection } from "./settlementProjection.js";
import type { PriceTick, SideName } from "./types.js";

export const SETTLEMENT_ENTRY_VERSION = "sammy-settlement-v1";
export const SETTLEMENT_MIN_EDGE = 0.01;
export const SETTLEMENT_MAX_FEED_AGE_MS = 3_000;
export const SETTLEMENT_MAX_RECON_ERROR_USD = 0.02;

export interface SettlementCalibration {
  version: typeof SETTLEMENT_ENTRY_VERSION;
  researchOnly: true;
  feature: "logit-side-probability";
  intercept: number;
  slope: number;
  minEdge: number;
  trainedBefore: string;
  trainingRows: number;
  inputSha256: string;
}
export interface SettlementEntryAssessment {
  allowed: boolean;
  reason: string;
  rawProbability?: number;
  calibratedProbability?: number;
  effectivePrice?: number;
  edge?: number;
  reconstructionErrorUsd?: number;
}
export function validateSettlementCalibration(value: unknown): asserts value is SettlementCalibration {
  const m = value as SettlementCalibration | null;
  if (!m || m.version !== SETTLEMENT_ENTRY_VERSION || m.researchOnly !== true || m.feature !== "logit-side-probability"
      || !Number.isFinite(m.intercept) || Math.abs(m.intercept) > 20 || !Number.isFinite(m.slope) || m.slope < 0 || m.slope > 10
      || m.minEdge !== SETTLEMENT_MIN_EDGE || !Number.isFinite(Date.parse(m.trainedBefore))
      || !Number.isInteger(m.trainingRows) || m.trainingRows < 100 || !/^[a-f0-9]{64}$/.test(m.inputSha256)) {
    throw new Error("Invalid paper settlement calibration artifact");
  }
}
export function probabilityLogit(p: number): number {
  const clipped = Math.max(0.0001, Math.min(0.9999, p));
  return Math.log(clipped / (1 - clipped));
}
export function calibratedSettlementProbability(rawProbability: number, model: Pick<SettlementCalibration, "intercept" | "slope">): number {
  const z = Math.max(-30, Math.min(30, model.intercept + model.slope * probabilityLogit(rawProbability)));
  return 1 / (1 + Math.exp(-z));
}

/** Fail closed if the observed TWAP does not validate the assumed 60s/2s-lag reconstruction. */
export function settlementProjectionQuality(input: {
  projection?: SettlementProjection; latestTwap?: PriceTick; nowMs: number; endMs: number;
}): { ok: boolean; reason?: string; reconstructionErrorUsd?: number } {
  const p = input.projection, twap = input.latestTwap;
  const fail = (reason: string) => ({ ok: false, reason });
  if (!Number.isFinite(input.nowMs) || !Number.isFinite(input.endMs) || input.nowMs >= input.endMs) return fail("market has expired or time is invalid");
  if (!p || !twap || twap.source !== "twap60") return fail("settlement projection or TWAP unavailable");
  if (!Number.isFinite(p.chainlinkSpot) || p.chainlinkSpot <= 0 || !Number.isFinite(p.projected) || p.projected <= 0
      || !Number.isFinite(p.marginUsd) || !Number.isInteger(p.knownSeconds) || p.knownSeconds < 0 || p.knownSeconds > 60
      || (p.knownSeconds > 0 && (!Number.isFinite(p.knownMean) || p.knownMean! <= 0))) return fail("malformed settlement projection");
  if (!Number.isFinite(p.chainlinkAgeMs) || p.chainlinkAgeMs < 0 || p.chainlinkAgeMs > SETTLEMENT_MAX_FEED_AGE_MS) return fail("Chainlink spot stale or future-dated");
  const twapAge = input.nowMs - twap.tsMs;
  if (!Number.isFinite(twapAge) || twapAge < 0 || twapAge > SETTLEMENT_MAX_FEED_AGE_MS) return fail("settlement TWAP stale or future-dated");
  if (p.reconstructedTwapSamples !== 60 || p.reconstructedTwapAtMs !== twap.tsMs
      || !Number.isFinite(p.reconstructedTwap60) || !Number.isFinite(twap.value)) return fail("full 60-second reconstruction unavailable");
  const error = Math.abs(p.reconstructedTwap60! - twap.value);
  if (error > SETTLEMENT_MAX_RECON_ERROR_USD) return { ok: false, reason: "Chainlink reconstruction disagrees with published TWAP", reconstructionErrorUsd: error };
  const end = input.endMs - SETTLEMENT_TWAP_LAG_MS;
  const start = end - SETTLEMENT_TWAP_WINDOW_MS;
  const lastSecond = Math.round((input.nowMs - p.chainlinkAgeMs) / 1000) * 1000;
  const expected = Math.max(0, Math.min(60, Math.floor((Math.min(lastSecond, end - 1000) - start) / 1000) + 1));
  if (p.knownSeconds !== expected) return fail("missing seconds in observed settlement window");
  if (!Number.isFinite(p.sigmaPerSqrtSec) || p.sigmaPerSqrtSec! <= 0 || !Number.isFinite(p.stdUsd) || p.stdUsd! <= 0
      || !Number.isFinite(p.probUp) || p.probUp! < 0 || p.probUp! > 1) return fail("settlement uncertainty unavailable");
  return { ok: true, reconstructionErrorUsd: error };
}

export function assessSettlementEntry(input: {
  side: SideName; effectivePrice: number; projection?: SettlementProjection; latestTwap?: PriceTick;
  nowMs: number; endMs: number; model: SettlementCalibration;
}): SettlementEntryAssessment {
  validateSettlementCalibration(input.model);
  const quality = settlementProjectionQuality(input);
  if (!quality.ok) return { allowed: false, reason: quality.reason!, reconstructionErrorUsd: quality.reconstructionErrorUsd };
  if (!Number.isFinite(input.effectivePrice) || input.effectivePrice <= 0 || input.effectivePrice >= 1) return { allowed: false, reason: "invalid all-in execution price" };
  const raw = input.side === "Up" ? input.projection!.probUp! : 1 - input.projection!.probUp!;
  const probability = calibratedSettlementProbability(raw, input.model);
  const edge = probability - input.effectivePrice;
  const allowed = edge + 1e-12 >= input.model.minEdge;
  return { allowed, reason: `${allowed ? "settlement entry accepted" : "settlement entry veto"}: estimated ${(probability * 100).toFixed(2)}% vs all-in ${(input.effectivePrice * 100).toFixed(2)}c; edge ${(edge * 100).toFixed(2)}c (requires ${(input.model.minEdge * 100).toFixed(2)}c)`,
    rawProbability: raw, calibratedProbability: probability, effectivePrice: input.effectivePrice, edge, reconstructionErrorUsd: quality.reconstructionErrorUsd };
}
