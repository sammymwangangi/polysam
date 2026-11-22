import test from 'node:test';
import assert from 'node:assert/strict';
import { assessSettlementEntry, calibratedSettlementProbability, settlementProjectionQuality, validateSettlementCalibration,
  SETTLEMENT_ENTRY_VERSION, type SettlementCalibration } from '../src/settlementEntryModel.js';
import { projectSettlement, finalTwapVarianceFactor, type SettlementProjection } from '../src/settlementProjection.js';

const nowMs = 1_800_000_000_000, endMs = nowMs + 100_000;
const twap = { source: 'twap60' as const, tsMs: nowMs - 1000, value: 2000 };
const projection: SettlementProjection = { chainlinkSpot: 2001, chainlinkAgeMs: 1000, reconstructedTwap60: 2000,
  reconstructedTwapAtMs: twap.tsMs, reconstructedTwapSamples: 60, knownSeconds: 0,
  projected: 2001, marginUsd: 1, sigmaPerSqrtSec: .1, stdUsd: .6, z: 2, probUp: .98 };
const model: SettlementCalibration = { version: SETTLEMENT_ENTRY_VERSION, researchOnly: true, feature: 'logit-side-probability',
  intercept: 0, slope: 1, minEdge: .01, trainedBefore: '2026-11-12T00:00:00+03:00', trainingRows: 100, inputSha256: 'a'.repeat(64) };
const input = () => ({ projection: { ...projection }, latestTwap: { ...twap }, nowMs, endMs });

test('all-in cost and the selected side determine entry margin', () => {
  const yes = assessSettlementEntry({ ...input(), side: 'Up', effectivePrice: .96, model });
  assert.equal(yes.allowed, true); assert.ok(Math.abs(yes.edge! - .02) < 1e-9);
  assert.equal(assessSettlementEntry({ ...input(), side: 'Down', effectivePrice: .5, model }).allowed, false);
  assert.equal(assessSettlementEntry({ ...input(), side: 'Up', effectivePrice: .975, model }).allowed, false);
});
test('calibration tempers raw overconfidence and uses no market outcome', () => {
  const calibrated = calibratedSettlementProbability(.99, { intercept: 0, slope: .2 });
  assert.ok(calibrated < .8 && calibrated > .5);
  assert.equal(assessSettlementEntry({ ...input(), side: 'Up', effectivePrice: .9, model: { ...model, slope: .2 } }).allowed, false);
});
test('missing, stale, future, and malformed observations fail closed', () => {
  assert.equal(settlementProjectionQuality({ ...input(), projection: undefined }).ok, false);
  for (const age of [NaN, -1, 3001]) assert.equal(settlementProjectionQuality({ ...input(), projection: { ...projection, chainlinkAgeMs: age } }).ok, false);
  for (const ts of [nowMs + 1, nowMs - 3001]) assert.equal(settlementProjectionQuality({ ...input(), latestTwap: { ...twap, tsMs: ts } }).ok, false);
  assert.equal(settlementProjectionQuality({ ...input(), endMs: nowMs }).ok, false);
  assert.equal(settlementProjectionQuality({ ...input(), projection: { ...projection, probUp: NaN } }).ok, false);
});
test('validating the actual 60-second feed rejects sparse or mismatched reconstruction', () => {
  assert.equal(settlementProjectionQuality(input()).ok, true);
  assert.equal(settlementProjectionQuality({ ...input(), projection: { ...projection, reconstructedTwapSamples: 59 } }).ok, false);
  assert.equal(settlementProjectionQuality({ ...input(), projection: { ...projection, reconstructedTwap60: 2000.03 } }).ok, false);
  assert.equal(settlementProjectionQuality({ ...input(), projection: { ...projection, reconstructedTwapAtMs: twap.tsMs - 1000 } }).ok, false);
});
test('a partial settling average must include every observed second', () => {
  // Window ends in 28s; the newest price is at now-1s, so 32 of 60 seconds are known.
  const x = { ...input(), endMs: nowMs + 30_000, projection: { ...projection, knownSeconds: 32, knownMean: 2000 } };
  assert.equal(settlementProjectionQuality(x).ok, true);
  assert.equal(settlementProjectionQuality({ ...x, projection: { ...x.projection, knownSeconds: 31 } }).ok, false);
  assert.equal(settlementProjectionQuality({ ...x, projection: { ...x.projection, knownMean: NaN } }).ok, false);
});
test('invalid execution prices and corrupted or live-capable artifacts cannot pass', () => {
  for (const effectivePrice of [0, 1, NaN, Infinity]) assert.equal(assessSettlementEntry({ ...input(), side: 'Up', effectivePrice, model }).allowed, false);
  for (const bad of [{ researchOnly: false }, { minEdge: 0 }, { slope: -1 }, { trainingRows: 2 }, { inputSha256: '' }, { intercept: NaN }]) {
    assert.throws(() => validateSettlementCalibration({ ...model, ...bad }));
  }
});
test('TWAP uncertainty contracts as settlement becomes fixed', () => {
  assert.equal(finalTwapVarianceFactor(0), 0);
  assert.ok(finalTwapVarianceFactor(120) > finalTwapVarianceFactor(60));
  assert.ok(finalTwapVarianceFactor(60) > finalTwapVarianceFactor(20));
});
test('reconstructing known settlement seconds changes the forecast away from current spot', () => {
  const ticks = Array.from({ length: 121 }, (_, i) => ({ source: 'chainlink_spot' as const, tsMs: nowMs - (120-i)*1000, value: 2000 + (i % 2)*.1 }));
  const p = projectSettlement({ chainlinkTicks: ticks, strike: 2000, nowMs, endMs: nowMs + 30000 });
  assert.ok(p); assert.equal(p.knownSeconds, 33); assert.ok(p.projected > 2000); assert.ok(p.sigmaPerSqrtSec! > 0);
});
