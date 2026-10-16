/**
 * LIVE trading windows (EAT, minute precision). When any are configured, new LIVE entries are only allowed
 * inside one of them; ARM stays the operator's master switch and exits are never blocked.
 * Format: "11:00-11:30,13:20-14:00,22:00-23:00" (end exclusive; a window may wrap past midnight).
 */
export interface LiveWindow { start: number; end: number; label: string }

export interface LiveWindowStatus {
  configured: boolean;
  open: boolean;
  /** Window the clock is in now, when open. */
  current?: string;
  /** Next window to open, when closed. */
  next?: string;
  minutesToNext?: number;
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
    const [a, b] = part.split("-");
    if (a == null || b == null) throw new Error(`Invalid window "${part}" in ${name} (expected HH:MM-HH:MM)`);
    const start = toMinutes(a, name), end = toMinutes(b, name) % 1440;
    if (start === end) throw new Error(`Empty window "${part}" in ${name}`);
    return { start, end, label: `${a.trim()}-${b.trim()}` };
  });
}

const inside = (w: LiveWindow, m: number) => (w.start < w.end ? m >= w.start && m < w.end : m >= w.start || m < w.end);

export function liveWindowStatus(nowMs: number, windows: LiveWindow[]): LiveWindowStatus {
  if (!windows.length) return { configured: false, open: true };
  const d = new Date(nowMs + EAT_OFFSET_MS);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  const cur = windows.find((w) => inside(w, m));
  if (cur) return { configured: true, open: true, current: cur.label };
  const next = [...windows].sort((x, y) => ((x.start - m + 1440) % 1440) - ((y.start - m + 1440) % 1440))[0];
  return { configured: true, open: false, next: next.label, minutesToNext: (next.start - m + 1440) % 1440 };
}
