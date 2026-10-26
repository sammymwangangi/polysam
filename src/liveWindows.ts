/**
 * LIVE trading windows (EAT, minute precision). When any are configured, new LIVE entries are only allowed
 * inside one of them; ARM stays the operator's master switch and exits are never blocked.
 * Format: "11:00-11:30,13:20-14:00,22:00-23:00" (end exclusive; a window may wrap past midnight).
 * A window may carry its own live stake: "23:00-07:00@5" trades $5 there; windows without "@" use LIVE_STAKE_USD.
 * Skip days are calendar days in EAT: with Fri skipped, 23:00-07:00 runs Thu 23:00-24:00 and again from Sat 00:00.
 */
export interface LiveWindow { start: number; end: number; label: string; stakeUsd?: number }

export interface LiveWindowStatus {
  configured: boolean;
  open: boolean;
  /** Window the clock is in now, when open. */
  current?: string;
  /** The open window's own stake ("@5"); undefined = LIVE_STAKE_USD. */
  stakeUsd?: number;
  /** Next window to open, when closed. */
  next?: string;
  minutesToNext?: number;
  /** Set when today is one of LIVE_SKIP_DAYS_EAT. */
  skippedDay?: string;
}

const EAT_OFFSET_MS = 3 * 3600_000; // EAT is UTC+3 all year (no daylight saving)

function toMinutes(hhmm: string, name: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  const h = Number(m?.[1]), min = Number(m?.[2]);
  if (!m || h > 24 || min > 59 || (h === 24 && min > 0)) throw new Error(`Invalid time "${hhmm}" in ${name} (expected HH:MM)`);
  return h * 60 + min;
}

export function parseLiveWindows(raw: string | undefined, name = "LIVE_WINDOWS_EAT"): LiveWindow[] {
  const text = (raw ?? "").trim();
  if (!text || text.toLowerCase() === "off") return [];
  return text.split(",").map((part) => {
    const [range, stakeText, extra] = part.split("@");
    const [a, b] = range.split("-");
    if (a == null || b == null || extra != null) throw new Error(`Invalid window "${part}" in ${name} (expected HH:MM-HH:MM or HH:MM-HH:MM@stake)`);
    const start = toMinutes(a, name), end = toMinutes(b, name) % 1440;
    if (start === end) throw new Error(`Empty window "${part}" in ${name}`);
    let stakeUsd: number | undefined;
    if (stakeText != null) {
      stakeUsd = Number(stakeText.trim());
      if (!Number.isFinite(stakeUsd) || stakeUsd < 1 || stakeUsd > 10_000) throw new Error(`Invalid stake "${stakeText}" in window "${part}" of ${name} (use e.g. 23:00-07:00@5)`);
    }
    return { start, end, stakeUsd, label: `${a.trim()}-${b.trim()}${stakeUsd != null ? `@${stakeUsd}` : ""}` };
  });
}

export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Fri" or "Sat,Sun" -> weekday numbers (0 = Sunday), in EAT. Empty = trade every day. */
export function parseSkipDays(raw: string | undefined, name = "LIVE_SKIP_DAYS_EAT"): number[] {
  const text = (raw ?? "").trim();
  if (!text || text.toLowerCase() === "off") return [];
  return [...new Set(text.split(",").map((d) => {
    const i = DAY_NAMES.findIndex((n) => n.toLowerCase() === d.trim().slice(0, 3).toLowerCase());
    if (i < 0) throw new Error(`Invalid day "${d.trim()}" in ${name} (use Mon,Tue,Wed,Thu,Fri,Sat,Sun)`);
    return i;
  }))].sort();
}

const inside = (w: LiveWindow, m: number) => (w.start < w.end ? m >= w.start && m < w.end : m >= w.start || m < w.end);
const eatParts = (ms: number) => { const d = new Date(ms + EAT_OFFSET_MS); return { day: d.getUTCDay(), m: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
function openAt(ms: number, windows: LiveWindow[], skipDays: number[]): LiveWindow | true | undefined {
  const { day, m } = eatParts(ms);
  if (skipDays.includes(day)) return undefined;
  if (!windows.length) return true;
  return windows.find((w) => inside(w, m));
}

export function liveWindowStatus(nowMs: number, windows: LiveWindow[], skipDays: number[] = []): LiveWindowStatus {
  if (!windows.length && !skipDays.length) return { configured: false, open: true };
  const cur = openAt(nowMs, windows, skipDays);
  if (cur) return { configured: true, open: true, current: cur === true ? "all day" : cur.label, stakeUsd: cur === true ? undefined : cur.stakeUsd };
  // Find the next opening minute (at most 8 days ahead) and name it, with the day when it is not today.
  const today = eatParts(nowMs).day, startMin = Math.floor(nowMs / 60_000) * 60_000;
  for (let i = 1; i <= 8 * 1440; i++) {
    const t = startMin + i * 60_000, o = openAt(t, windows, skipDays);
    if (!o) continue;
    const { day } = eatParts(t);
    const label = o === true ? "00:00" : o.label;
    return { configured: true, open: false, next: day === today ? label : `${DAY_NAMES[day]} ${label}`, minutesToNext: i, skippedDay: skipDays.includes(today) ? DAY_NAMES[today] : undefined };
  }
  return { configured: true, open: false, skippedDay: skipDays.includes(today) ? DAY_NAMES[today] : undefined };
}
