// Offline calibration/replay; imports only pure probability and quality checks, never config or a broker.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assessSettlementEntry, calibratedSettlementProbability, probabilityLogit, settlementProjectionQuality,
  SETTLEMENT_ENTRY_VERSION, SETTLEMENT_MIN_EDGE, type SettlementCalibration } from '../src/settlementEntryModel.js';
import type { SettlementProjection } from '../src/settlementProjection.js';
import type { PriceTick, SideName } from '../src/types.js';

interface Row { id: string; market: string; side: SideName; openedAt: string; closedAt: string; stakeUsd: number; shares: number;
  entryEffectivePrice: number; realizedPnlUsd: number; officialOutcome: SideName;
  exitReason: string;
  projectionTick?: { ts: string; entryJournalTs: string; ageAtEntryMs: number; remaining: number; settlement: SettlementProjection; latestTwap: PriceTick };
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const input = process.argv[2] ?? 'data/settlement-research-input-2026-11-15.json';
const bytes = fs.readFileSync(path.resolve(root, input));
const source = JSON.parse(bytes.toString('utf8')) as { method: string; rows: Row[]; ledgerSha256: string };
const hash = crypto.createHash('sha256').update(bytes).digest('hex');
const day = (p: Row) => new Date(Date.parse(p.openedAt) + 10800000).toISOString().slice(0, 10);
const inputs = (p: Row) => {
  const endMs = (Number(p.market.split('-').at(-1)) + 300) * 1000;
  return { side: p.side, effectivePrice: p.stakeUsd / p.shares, projection: p.projectionTick?.settlement,
    latestTwap: p.projectionTick?.latestTwap, nowMs: endMs - (p.projectionTick?.remaining ?? NaN) * 1000, endMs };
};
const eligible = source.rows.filter(p => p.stakeUsd > 0 && p.shares > 0 && p.projectionTick
  && Date.parse(p.projectionTick.ts) <= Date.parse(p.projectionTick.entryJournalTs) && p.projectionTick.ageAtEntryMs <= 5000
  && inputs(p).nowMs <= Date.parse(p.openedAt)
  && settlementProjectionQuality(inputs(p)).ok);
const raw = (p: Row) => p.side === 'Up' ? p.projectionTick!.settlement.probUp! : 1 - p.projectionTick!.settlement.probUp!;
const won = (p: Row) => Number(p.side === p.officialOutcome);
const train = eligible.filter(p => day(p) < '2026-11-08' && Date.parse(p.closedAt) < Date.parse('2026-11-07T21:00:00Z'));
const validation = eligible.filter(p => day(p) >= '2026-11-08' && day(p) < '2026-11-12'
  && Date.parse(p.closedAt) < Date.parse('2026-11-11T21:00:00Z'));
const later = eligible.filter(p => day(p) >= '2026-11-12');
if (train.length < 100 || validation.length < 30) throw new Error(`Insufficient calibration rows: train ${train.length}, validation ${validation.length}`);

function fit(rows: Row[], lambda: number) {
  // Two-parameter monotone Platt calibration. Regularization chosen by validation log loss, not trading P&L.
  let intercept = 0, slope = 1;
  const xs = rows.map(p => probabilityLogit(raw(p)));
  for (let i = 0; i < 12000; i++) {
    let gi = 0, gs = 0;
    rows.forEach((p, n) => {
      const probability = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, intercept + slope * xs[n]))));
      const error = probability - won(p);
      gi += error / rows.length; gs += error * xs[n] / rows.length;
    });
    intercept = Math.max(-20, Math.min(20, intercept - .03 * (gi + lambda * intercept)));
    slope = Math.max(0, Math.min(10, slope - .03 * (gs + lambda * (slope - 1))));
  }
  return { intercept, slope };
}
const logLoss = (rows: Row[], prediction: (p: Row) => number) => rows.reduce((sum, p) => {
  const prob = Math.max(.000001, Math.min(.999999, prediction(p))), y = won(p);
  return sum - y * Math.log(prob) - (1 - y) * Math.log(1 - prob);
}, 0) / rows.length;
const options = [.001, .01, .1, 1].map(lambda => {
  const coefficients = fit(train, lambda);
  return { lambda, ...coefficients, validationLogLoss: logLoss(validation, p => calibratedSettlementProbability(raw(p), coefficients)) };
});
const selected = [...options].sort((a, b) => a.validationLogLoss - b.validationLogLoss)[0];
const refitRows = [...train, ...validation];
const model: SettlementCalibration = { version: SETTLEMENT_ENTRY_VERSION, researchOnly: true, feature: 'logit-side-probability',
  ...fit(refitRows, selected.lambda), minEdge: SETTLEMENT_MIN_EDGE, trainedBefore: '2026-11-12T00:00:00+03:00',
  trainingRows: refitRows.length, inputSha256: hash };
function stats(rows: Row[]) {
  let units = 0, peak = 0, maxDrawdown = 0;
  for (const p of [...rows].sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt))) {
    units += (won(p) ? p.shares / p.stakeUsd : 0) - 1; peak = Math.max(peak, units); maxDrawdown = Math.max(maxDrawdown, peak - units);
  }
  return { trades: rows.length, wins: rows.filter(p => won(p)).length, losses: rows.filter(p => !won(p)).length,
    actualLedgerPnlUsd: rows.reduce((a, p) => a + p.realizedPnlUsd, 0),
    heldToOfficialSettlementPnlUsd: rows.reduce((a,p)=>a+(won(p)?p.shares:0)-p.stakeUsd,0),
    historicalEarlyExits: rows.filter(p => p.exitReason !== 'official_resolution').length,
    flatStakeUnitProfit: units, flatStakeUnitDrawdown: maxDrawdown };
}
function compare(rows: Row[]) {
  const accepted = rows.filter(p => assessSettlementEntry({ ...inputs(p), model }).allowed);
  const rawAccepted = rows.filter(p => raw(p) - p.stakeUsd / p.shares >= SETTLEMENT_MIN_EDGE);
  return { matchedBaseline: stats(rows), rawUncalibratedGate: stats(rawAccepted), calibratedGate: stats(accepted), skipped: stats(rows.filter(p => !accepted.includes(p))),
    calibration: rows.length ? { rawLogLoss: logLoss(rows, raw), calibratedLogLoss: logLoss(rows, p => calibratedSettlementProbability(raw(p), model)),
      allInPriceReferenceLogLoss: logLoss(rows, p => p.stakeUsd / p.shares), meanRawProbability: rows.reduce((a,p)=>a+raw(p),0)/rows.length,
      meanCalibratedProbability: rows.reduce((a,p)=>a+calibratedSettlementProbability(raw(p), model),0)/rows.length } : null };
}
const rejectionReasons: Record<string, number> = {};
for (const p of source.rows.filter(p => !eligible.includes(p))) {
  const reason = !p.projectionTick ? 'no preceding projection within 5s' : settlementProjectionQuality(inputs(p)).reason ?? 'invalid entry match';
  rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
}
const report = {
  generatedAt: new Date().toISOString(), input, inputSha256: hash, ledgerSha256: source.ledgerSha256,
  method: {
    matching: source.method, calibration: 'One outcome per recorded SAMMY entry. Train before Nov 8; select regularization by Nov 8-11 probability loss; refit only pre-Nov 12 outcomes. No price-margin optimization.',
    scope: 'Entry veto of recorded trades only; excludes missing/poor-quality projections. Does not simulate delayed replacement entries or live execution.',
    limitations: 'November outcomes have already been discussed; later-period results are retrospective, not untouched evidence. Unknown local tick availability delays and the difference between delayed historical projection vs fresh prospective calculation remain.',
    assumptions: '60s rolling Chainlink TWAP; measured 2s lag; Gaussian driftless random-walk approximation followed by empirical probability calibration. Reconstruction check is not proof of forecast accuracy.',
    returns: 'Primary unit returns hold every recorded entry to its official outcome, using recorded net shares/cost. Actual ledger P&L is separate and may include early exits. Historical stake sums and $1 unit sums are not bankrolled trading simulations.',
    quality: 'Full 60-second reconstruction, <=2c reconstruction error, <=3s spot/TWAP age, dense observed settling window, positive finite volatility.',
  },
  coverage: { entries: source.rows.length, qualityMatched: eligible.length, train: train.length, validation: validation.length, later: later.length, rejectionReasons },
  fullInputBaseline: stats(source.rows),
  laterFullInputBaseline: stats(source.rows.filter(p => day(p) >= '2026-11-12')),
  selection: options, model,
  periods: { developmentInSample: compare(train), validationRefitInSample: compare(validation), laterRetrospective: compare(later) },
  laterDays: Object.fromEntries([...new Set(later.map(day))].map(date => [date, compare(later.filter(p => day(p) === date))])),
};
const dir = path.join(root, 'data/settlement-entry-audit');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(dir, 'calibration.json'), JSON.stringify(model, null, 2));
console.log(JSON.stringify({ coverage: report.coverage, selected, model, periods: report.periods, laterDays: report.laterDays }, null, 2));
