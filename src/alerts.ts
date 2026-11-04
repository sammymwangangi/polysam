import { config } from "./config.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Phone alerts through a Telegram bot. Off unless TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
 * Messages are queued and sent about one per second (Telegram's per-chat limit); a send failure never
 * affects trading. The token is never logged.
 */
/** One row of tap buttons under a message; `data` comes back to telegramCommands.ts as a callback. */
export type AlertButton = { text: string; data: string };

export class Alerts {
  private queue: { text: string; buttons?: AlertButton[][] }[] = [];
  private sending = false;
  private lastSent = new Map<string, number>();
  readonly name = config.alertBotName || `SAMMY :${config.dashboardPort}`;

  get enabled(): boolean { return Boolean(config.telegramBotToken && config.telegramChatId); }

  /** `key` + `minIntervalMs` suppress repeats of the same problem (default: once per 15 minutes). */
  send(text: string, opts: { key?: string; minIntervalMs?: number; buttons?: AlertButton[][] } = {}): void {
    if (!this.enabled) return;
    if (opts.key) {
      const last = this.lastSent.get(opts.key) ?? 0;
      if (Date.now() - last < (opts.minIntervalMs ?? 15 * 60_000)) return;
      this.lastSent.set(opts.key, Date.now());
    }
    if (this.queue.length >= 50) this.queue.shift();
    this.queue.push({ text: `${this.name} · ${text}`, buttons: opts.buttons?.filter((row) => row.length) });
    void this.drain();
  }

  /** Waits (bounded) for queued messages, e.g. before the process exits on a crash. */
  async flush(timeoutMs = 5_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while ((this.queue.length || this.sending) && Date.now() < until) await sleep(100);
  }

  private scrub(msg: string): string {
    return config.telegramBotToken ? msg.split(config.telegramBotToken).join("***") : msg;
  }

  private async drain(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length) {
        const { text, buttons } = this.queue[0];
        let retryAfterMs = 0;
        try {
          const r = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chat_id: config.telegramChatId, text: text.slice(0, 4000), disable_web_page_preview: true,
              ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (r.status === 429) {
            const j = await r.json().catch(() => ({})) as any;
            retryAfterMs = Math.min(60, Number(j?.parameters?.retry_after) || 5) * 1000;
          } else if (!r.ok) {
            console.warn(`[alerts] Telegram rejected the message (HTTP ${r.status}); check TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID`);
          }
        } catch (err) {
          console.warn(`[alerts] Telegram send failed: ${this.scrub(err instanceof Error ? err.message : String(err))}`);
        }
        if (retryAfterMs) { await sleep(retryAfterMs); continue; }
        this.queue.shift();
        await sleep(1_100);
      }
    } finally {
      this.sending = false;
    }
  }
}

export const alerts = new Alerts();
