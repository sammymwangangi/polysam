import fs from "node:fs";
import path from "node:path";

export class Journal {
  private file: string;
  constructor() {
    fs.mkdirSync("data", { recursive: true });
    this.file = path.join("data", `shadow-${new Date().toISOString().slice(0, 10)}.ndjson`);
  }
  write(kind: string, payload: unknown): void {
    fs.appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), kind, payload }) + "\n");
  }
}
