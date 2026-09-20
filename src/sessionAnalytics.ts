import type { SessionBucket } from "./types.js";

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

function partsFor(value: string): Record<string, string> {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid trade timestamp: ${value}`);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SESSION_ANALYTICS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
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
  Object.assign(trade, sessionMetadata(trade.openedAt));
  return true;
}

export function updateExcursions(trade: SessionTrackedTrade, pnlUsd: number): void {
  if (!Number.isFinite(pnlUsd)) return;
  trade.maeUsd = Math.min(trade.maeUsd ?? 0, pnlUsd);
  trade.mfeUsd = Math.max(trade.mfeUsd ?? 0, pnlUsd);
}
