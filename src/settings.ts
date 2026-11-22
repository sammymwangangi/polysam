import fs from "node:fs";
import { config, parseLiveSides } from "./config.js";
import { DAY_NAMES, parseLiveWindows, parseSkipDays } from "./liveWindows.js";
import type { LiveSides } from "./types.js";

export const sidesLabel = (s: LiveSides) => (s === "Both" ? "both sides" : `${s} only`);

/** LIVE SIDE toggle: which side live may buy. Saved to .env first, then applied, so it is all-or-nothing. */
export function applyLiveSides(input: unknown): { ok: boolean; message: string; changes: string[] } {
  try {
    const raw = (input as { sides?: unknown } | null)?.sides;
    if (typeof raw !== "string") throw new Error("Live side must be Both, Up or Down");
    const next = parseLiveSides(raw);
    if (next === config.liveSides) return { ok: true, message: `Live already trades ${sidesLabel(next)}`, changes: [] };
    const change = `Live sides: ${sidesLabel(config.liveSides)} -> ${sidesLabel(next)}`;
    writeEnv({ LIVE_SIDES: next });
    config.liveSides = next;
    return { ok: true, message: `Saved and applied: ${change}${next === "Both" ? "" : ` (paper still trades both)`}`, changes: [change] };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err), changes: [] };
  }
}

/** Live entry slots offered on the dashboard (EAT). Notes come from the Oct 2026 paper reviews. */
export const WINDOW_SLOTS: { label: string; note: string }[] = [
  { label: "09:00-09:30", note: "mixed" },
  { label: "09:30-11:00", note: "good in test" },
  { label: "11:00-11:30", note: "best" },
  { label: "12:20-12:50", note: "best" },
  { label: "13:20-14:00", note: "best" },
  { label: "14:30-15:00", note: "good in test" },
  { label: "17:30-18:00", note: "good in test" },
  { label: "19:30-20:00", note: "good in test" },
  { label: "20:30-21:00", note: "good in test" },
  { label: "21:00-21:30", note: "good" },
  { label: "22:00-22:30", note: "good" },
  { label: "22:30-23:00", note: "best" },
];
/** Live stops are kept at this share of the stake so the startup check (stop < stake) always passes. */
const STOP_RATIO = 0.6;

export interface EditableSettings {
  liveStakeUsd: number;
  liveMaxDailyLossUsd: number;
  livePilotMaxTrades: number;
  paperStakeUsd: number;
  holdToSettlement: boolean;
  /** Selected window labels; empty = live may enter at any time. */
  liveWindows: string[];
  /** Weekday names with no live trading, e.g. ["Fri"]. */
  liveSkipDays: string[];
}

const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const span = (label: string) => [toMin(label.slice(0, 5)), toMin(label.slice(6))] as const;
/** A slot counts as selected when one configured window covers it completely. */
function covered(label: string): boolean {
  const [a, b] = span(label);
  return config.liveWindowsEat.some((w) => w.stakeUsd == null && w.start < w.end && w.start <= a && w.end >= b);
}
/** True when the window is exactly a run of offered slots (e.g. 22:00-23:00 = 22:00-22:30 + 22:30-23:00). */
function representable(w: { start: number; end: number; stakeUsd?: number }): boolean {
  // A window with its own stake stays a custom entry so saving from the dashboard keeps its "@stake".
  if (w.start >= w.end || w.stakeUsd != null) return false;
  const inside = WINDOW_SLOTS.map((s) => span(s.label)).filter(([a, b]) => a >= w.start && b <= w.end);
  return inside.reduce((t, [a, b]) => t + (b - a), 0) === w.end - w.start;
}

export function currentSettings(pilotTradesUsed: number) {
  // Windows typed into .env by hand that no slot run represents are offered as extra "custom" slots,
  // so saving from the dashboard never drops them silently.
  const custom = config.liveWindowsEat.filter((w) => !representable(w)).map((w) => ({ label: w.label, note: w.stakeUsd != null ? `custom · $${w.stakeUsd} stake` : "custom", selected: true }));
  return {
    liveStakeUsd: config.liveStakeUsd,
    liveMaxDailyLossUsd: config.liveMaxDailyLossUsd,
    livePilotMaxTrades: config.livePilotMaxTrades,
    pilotTradesUsed,
    paperStakeUsd: config.stakeUsd,
    holdToSettlement: config.holdToSettlement,
    anyTime: config.liveWindowsEat.length === 0,
    skipDays: config.liveSkipDaysEat.map((d) => DAY_NAMES[d]),
    slots: [...WINDOW_SLOTS.map((s) => ({ ...s, selected: covered(s.label) })), ...custom],
  };
}

function num(v: unknown, name: string, min: number, max: number, integer = false): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw new Error(`${name} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}`);
  return n;
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Writes KEY=value lines into .env, replacing the active line for each key or appending it. */
export function writeEnv(values: Record<string, string>): void {
  const file = ".env";
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
  }
  const tmp = `${file}.tmp`;
  fs.rmSync(tmp, { force: true }); // a fresh file gets the mode below
  // .env holds the wallet key: owner read/write only (ignored on Windows).
  fs.writeFileSync(tmp, lines.join(eol), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Validates, applies to the running config and persists to .env. All-or-nothing. */
export function applySettings(input: unknown): { ok: boolean; message: string; changes: string[] } {
  try {
    const i = (input ?? {}) as Partial<EditableSettings>;
    const next = {
      liveStakeUsd: round2(num(i.liveStakeUsd, "Live stake", 1, 10_000)),
      liveMaxDailyLossUsd: round2(num(i.liveMaxDailyLossUsd, "Live daily loss cap", 1, 100_000)),
      livePilotMaxTrades: num(i.livePilotMaxTrades, "Pilot trade cap", 1, 100_000, true),
      paperStakeUsd: round2(num(i.paperStakeUsd, "Paper stake", 1, 100_000)),
      holdToSettlement: i.holdToSettlement === true,
    };
    if (!Array.isArray(i.liveWindows) || i.liveWindows.some((w) => typeof w !== "string")) throw new Error("Live windows must be a list of slots");
    const windowsText = [...new Set(i.liveWindows as string[])].sort().join(",");
    const windows = parseLiveWindows(windowsText);
    if (!Array.isArray(i.liveSkipDays) || i.liveSkipDays.some((d) => typeof d !== "string")) throw new Error("Skip days must be a list of weekdays");
    const skipDays = parseSkipDays((i.liveSkipDays as string[]).join(","));
    if (skipDays.length === 7) throw new Error("Skipping all 7 days would stop live completely; use DISARM instead");
    const skipText = skipDays.map((d) => DAY_NAMES[d]).join(",");

    const changes: string[] = [];
    const note = (label: string, before: unknown, after: unknown) => { if (before !== after) changes.push(`${label}: ${before} -> ${after}`); };
    const oldWindows = config.liveWindowsEat.map((w) => w.label).join(",") || "any time";
    note("Live stake $", config.liveStakeUsd, next.liveStakeUsd);
    note("Live daily loss cap $", config.liveMaxDailyLossUsd, next.liveMaxDailyLossUsd);
    note("Pilot trade cap", config.livePilotMaxTrades, next.livePilotMaxTrades);
    note("Paper stake $", config.stakeUsd, next.paperStakeUsd);
    note("Hold to settlement", config.holdToSettlement, next.holdToSettlement);
    note("Live windows", oldWindows, windowsText || "any time");
    note("Live skip days", config.liveSkipDaysEat.map((d) => DAY_NAMES[d]).join(",") || "none", skipText || "none");
    if (!changes.length) return { ok: true, message: "No changes", changes };

    const liveStop = round2(next.liveStakeUsd * STOP_RATIO), paperStop = round2(next.paperStakeUsd * STOP_RATIO);
    Object.assign(config, {
      liveStakeUsd: next.liveStakeUsd, liveMaxDailyLossUsd: next.liveMaxDailyLossUsd, livePilotMaxTrades: next.livePilotMaxTrades,
      stakeUsd: next.paperStakeUsd, holdToSettlement: next.holdToSettlement, liveWindowsEat: windows, liveSkipDaysEat: skipDays,
      liveStopLossUsd: liveStop, paperStopLossUsd: paperStop,
    });
    writeEnv({
      LIVE_STAKE_USD: String(next.liveStakeUsd), LIVE_MAX_DAILY_LOSS_USD: String(next.liveMaxDailyLossUsd),
      LIVE_PILOT_MAX_TRADES: String(next.livePilotMaxTrades), PAPER_STAKE_USD: String(next.paperStakeUsd),
      HOLD_TO_SETTLEMENT: String(next.holdToSettlement), LIVE_WINDOWS_EAT: windowsText, LIVE_SKIP_DAYS_EAT: skipText,
      LIVE_STOP_LOSS_USD: String(liveStop), PAPER_STOP_LOSS_USD: String(paperStop),
    });
    return { ok: true, message: `Saved and applied: ${changes.join("; ")}`, changes };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err), changes: [] };
  }
}
