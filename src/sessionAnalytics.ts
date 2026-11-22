import type { SessionBucket, SessionPerformanceRow } from "./types.js";

export const SESSION_ANALYTICS_TIME_ZONE = "Africa/Nairobi";

export interface SessionMetadata {
  entryTimestampEat: string;
  entryDateEat: string;
  entryHourEat: number;
  sessionBucket: SessionBucket;
}

export interface SessionTrackedTrade {
  openedAt: string;
  entryTimestampEat?: string;
  entryDateEat?: string;
  entryHourEat?: number;
  sessionBucket?: SessionBucket;
  maeUsd?: number;
  mfeUsd?: number;
}

// Building an Intl.DateTimeFormat is slow (tens of µs). Daily P/L runs dateKey over every trade several times a
// second, so formatters are built once and each trade timestamp's date is remembered (it never changes).
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const dayKeyMemo = new Map<string, Map<string, string>>(); // time zone -> timestamp -> date

/** Calendar date (YYYY-MM-DD) of `value` in `timeZone`; used for daily loss windows. */
export function dateKey(value: string | Date, timeZone: string): string {
  let memo = dayKeyMemo.get(timeZone);
  if (!memo) { memo = new Map(); dayKeyMemo.set(timeZone, memo); }
  if (typeof value === "string") { const hit = memo.get(value); if (hit) return hit; }
  let fmt = dayFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(value instanceof Date ? value : new Date(value));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const key = `${get("year")}-${get("month")}-${get("day")}`;
  if (typeof value === "string") {
    if (memo.size >= 50_000) memo.clear();
    memo.set(value, key);
  }
  return key;
}

const sessionFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SESSION_ANALYTICS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function partsFor(value: string): Record<string, string> {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid trade timestamp: ${value}`);
  const parts = sessionFormatter.formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function sessionBucketForEatHour(hour: number): SessionBucket {
  if (hour >= 4 && hour < 7) return "04:00-07:00";
  if (hour >= 7 && hour < 10) return "07:00-10:00";
  if (hour >= 10 && hour < 13) return "10:00-13:00";
  if (hour >= 13 && hour < 16) return "13:00-16:00";
  if (hour >= 16 && hour < 19) return "16:00-19:00";
  if (hour >= 19 && hour < 22) return "19:00-22:00";
  return "22:00-04:00";
}

export function sessionMetadata(openedAt: string): SessionMetadata {
  const parts = partsFor(openedAt);
  const hour = Number(parts.hour);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}`;
  return {
    entryTimestampEat: `${date} ${time} EAT`,
    entryDateEat: date,
    entryHourEat: hour,
    sessionBucket: sessionBucketForEatHour(hour),
  };
}

export function ensureSessionMetadata(trade: SessionTrackedTrade): boolean {
  if (
    trade.entryTimestampEat &&
    trade.entryDateEat &&
    Number.isInteger(trade.entryHourEat) &&
    trade.sessionBucket
  ) return false;
  try {
    Object.assign(trade, sessionMetadata(trade.openedAt));
    return true;
  } catch {
    return false;
  }
}

export function updateExcursions(trade: SessionTrackedTrade, pnlUsd: number): boolean {
  if (!Number.isFinite(pnlUsd)) return false;
  const previousMae = trade.maeUsd ?? 0;
  const previousMfe = trade.mfeUsd ?? 0;
  const nextMae = Math.min(previousMae, pnlUsd);
  const nextMfe = Math.max(previousMfe, pnlUsd);
  trade.maeUsd = nextMae;
  trade.mfeUsd = nextMfe;
  return nextMae !== previousMae || nextMfe !== previousMfe;
}


export interface PerformanceTrade extends SessionTrackedTrade {
  status?: string;
  realizedPnlUsd?: number;
}

const SESSION_ORDER: SessionBucket[] = [
  "04:00-07:00",
  "07:00-10:00",
  "10:00-13:00",
  "13:00-16:00",
  "16:00-19:00",
  "19:00-22:00",
  "22:00-04:00",
];

function summarize(label: string, trades: PerformanceTrade[]): SessionPerformanceRow {
  const xs = trades
    .filter((trade) => trade.status === "CLOSED" && Number.isFinite(trade.realizedPnlUsd))
    .sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  const pnls = xs.map((trade) => trade.realizedPnlUsd ?? 0);
  const wins = pnls.filter((value) => value > 1e-9);
  const losses = pnls.filter((value) => value < -1e-9);
  let equity = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  for (const pnl of pnls) {
    equity += pnl;
    peak = Math.max(peak, equity);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - equity);
  }
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const mae = xs.map((trade) => trade.maeUsd).filter((value): value is number => Number.isFinite(value));
  const mfe = xs.map((trade) => trade.mfeUsd).filter((value): value is number => Number.isFinite(value));
  return {
    label,
    trades: xs.length,
    wins: wins.length,
    losses: losses.length,
    winRate: xs.length ? wins.length / xs.length : 0,
    pnlUsd: sum(pnls),
    averagePnlUsd: xs.length ? sum(pnls) / xs.length : 0,
    averageWinUsd: wins.length ? sum(wins) / wins.length : 0,
    averageLossUsd: losses.length ? sum(losses) / losses.length : 0,
    maxDrawdownUsd,
    averageMaeUsd: mae.length ? sum(mae) / mae.length : undefined,
    averageMfeUsd: mfe.length ? sum(mfe) / mfe.length : undefined,
  };
}

export function sessionPerformance(trades: PerformanceTrade[]): SessionPerformanceRow[] {
  for (const trade of trades) ensureSessionMetadata(trade);
  return SESSION_ORDER.map((label) => summarize(label, trades.filter((trade) => trade.sessionBucket === label)));
}

export function hourlyPerformance(trades: PerformanceTrade[]): SessionPerformanceRow[] {
  for (const trade of trades) ensureSessionMetadata(trade);
  return Array.from({ length: 24 }, (_, hour) => {
    const label = `${String(hour).padStart(2, "0")}:00`;
    return summarize(label, trades.filter((trade) => trade.entryHourEat === hour));
  });
}
