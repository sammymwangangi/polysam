import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";

const DATA_DIR = "data";
const JOURNAL_RE = /^shadow-(\d{4}-\d{2}-\d{2})\.ndjson(\.gz)?$/;

export class Journal {
  private day = "";
  private file = "";
  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.roll();
  }
  /** One file per UTC day (it used to keep the process start date for as long as the bot ran). */
  private roll(): void {
    const day = new Date().toISOString().slice(0, 10);
    if (day === this.day) return;
    this.day = day;
    this.file = path.join(DATA_DIR, `shadow-${day}.ndjson`);
  }
  get currentFile(): string { return this.file; }
  write(kind: string, payload: unknown): void {
    this.roll();
    fs.appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), kind, payload }) + "\n");
  }
}

/** Journal files in date order, plain or gzipped (a day never has both after clean-up finishes). */
export function journalFiles(dir = DATA_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  const byDay = new Map<string, string>();
  for (const f of fs.readdirSync(dir)) {
    const m = JOURNAL_RE.exec(f);
    if (!m) continue;
    // Prefer the plain file while a compression of the same day is unfinished.
    if (!byDay.has(m[1]) || !m[2]) byDay.set(m[1], f);
  }
  return [...byDay.keys()].sort().map((d) => path.join(dir, byDay.get(d)!));
}

/** Streams the lines of a plain or gzipped journal file. */
export function journalLines(file: string): AsyncIterable<string> {
  const raw = fs.createReadStream(file);
  const input = file.endsWith(".gz") ? raw.pipe(zlib.createGunzip()) : raw;
  return readline.createInterface({ input, crlfDelay: Infinity });
}

export type JournalRow = { ts: string; kind: string; payload: any };

/** Parsed rows of the given kinds from every journal file (streamed, so multi-GB days are fine). */
export async function readJournalRows(kinds?: Set<string>, dir = DATA_DIR): Promise<JournalRow[]> {
  const out: JournalRow[] = [];
  for (const f of journalFiles(dir)) {
    for await (const line of journalLines(f)) {
      if (!line) continue;
      if (kinds) {
        const i = line.indexOf('"kind":"');
        if (i < 0 || !kinds.has(line.slice(i + 8, line.indexOf('"', i + 8)))) continue;
      }
      try { out.push(JSON.parse(line) as JournalRow); } catch { /* torn line */ }
    }
  }
  return out;
}

async function gunzippedSize(file: string): Promise<number> {
  let n = 0;
  await pipeline(fs.createReadStream(file), zlib.createGunzip(), async function* (src) { for await (const chunk of src) n += (chunk as Buffer).length; });
  return n;
}

/**
 * Gzips journal days older than `compressAfterDays` (the file is only removed after the compressed copy
 * has been read back and matches its size), and deletes compressed days older than `deleteAfterDays` (0 = never).
 * `canRun` is checked before each file so the work pauses during live trading windows.
 */
export async function cleanUpJournals(opts: { activeFile: string; compressAfterDays: number; deleteAfterDays: number; canRun: () => boolean; dir?: string }): Promise<{ compressed: number; deleted: number; savedBytes: number; stoppedEarly: boolean }> {
  const dir = opts.dir ?? DATA_DIR;
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  const ageDays = (day: string) => (today - Date.parse(day)) / 86400e3;
  let compressed = 0, deleted = 0, savedBytes = 0;
  for (const f of fs.readdirSync(dir).sort()) {
    const m = JOURNAL_RE.exec(f);
    if (!m) continue;
    const full = path.join(dir, f);
    if (path.resolve(full) === path.resolve(opts.activeFile)) continue;
    if (m[2]) {
      if (opts.deleteAfterDays > 0 && ageDays(m[1]) > opts.deleteAfterDays && !fs.existsSync(full.slice(0, -3))) {
        savedBytes += fs.statSync(full).size;
        fs.unlinkSync(full);
        deleted++;
      }
      continue;
    }
    if (ageDays(m[1]) < opts.compressAfterDays) continue;
    if (!opts.canRun()) return { compressed, deleted, savedBytes, stoppedEarly: true };
    const size = fs.statSync(full).size;
    const gz = full + ".gz", partial = gz + ".partial";
    try {
      await pipeline(fs.createReadStream(full), zlib.createGzip({ level: 6 }), fs.createWriteStream(partial));
      const check = await gunzippedSize(partial);
      if (check !== size) throw new Error(`verification failed (${check} of ${size} bytes)`);
      fs.renameSync(partial, gz);
      fs.unlinkSync(full);
      compressed++;
      savedBytes += size - fs.statSync(gz).size;
      console.log(`[logs] compressed ${f}: ${(size / 1e9).toFixed(2)} GB -> ${(fs.statSync(gz).size / 1e9).toFixed(2)} GB`);
    } catch (err) {
      try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
      console.warn(`[logs] could not compress ${f}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { compressed, deleted, savedBytes, stoppedEarly: false };
}
