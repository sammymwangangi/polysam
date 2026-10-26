import { config } from "./config.js";
import { alerts } from "./alerts.js";

/**
 * Telegram commands for the operator's phone. Only messages from TELEGRAM_CHAT_ID are obeyed; anything else is
 * ignored. Commands sent while the bot was offline (older than 2 minutes) are dropped, so an old /arm never fires
 * after a restart. Risky actions (/arm, /flatten) need a one-time code sent back within 60 seconds.
 * Only ONE bot process may poll a given Telegram bot token: set TELEGRAM_COMMANDS=false on any other bot using it.
 */
export type CommandHandler = (cmd: string, arg: string) => Promise<string>;

const CONFIRM: Record<string, string> = {
  "/arm": "ARM LIVE (real money, inside your windows)",
  "/flatten": "SELL the open LIVE position right now",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, body: unknown, timeoutMs = 15_000): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  return r.json();
}

export function startTelegramCommands(handler: CommandHandler): void {
  if (!config.telegramCommands || !alerts.enabled) return;
  const pending = new Map<string, { cmd: string; arg: string; expires: number }>();
  const strangers = new Set<string>();

  const handle = async (msg: any): Promise<void> => {
    const chat = String(msg?.chat?.id ?? "");
    const text = String(msg?.text ?? "").trim();
    if (!text.startsWith("/")) return;
    if (chat !== String(config.telegramChatId)) {
      if (!strangers.has(chat)) { strangers.add(chat); alerts.send(`🚫 Ignored a command from another Telegram chat (${chat}). Only your chat can control the bot.`); }
      return;
    }
    if (Date.now() / 1000 - Number(msg.date ?? 0) > 120) return; // sent while the bot was offline
    const [head, ...rest] = text.split(/\s+/);
    const cmd = head.toLowerCase().replace(/@.*$/, ""), arg = rest.join(" ");
    let reply: string;
    try {
      if (cmd === "/confirm") {
        const p = pending.get(arg.trim());
        pending.clear();
        reply = !p || Date.now() > p.expires ? "That code is wrong or expired. Send the command again." : await handler(p.cmd, p.arg);
      } else if (CONFIRM[cmd]) {
        const code = String(1000 + Math.floor(Math.random() * 9000));
        pending.clear();
        pending.set(code, { cmd, arg, expires: Date.now() + 60_000 });
        reply = `To ${CONFIRM[cmd]}, send:\n/confirm ${code}\n(valid 60 seconds)`;
      } else {
        reply = await handler(cmd, arg);
      }
    } catch (err) {
      reply = `⚠️ ${cmd} failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    alerts.send(reply);
  };

  void (async () => {
    let offset = 0, conflictWarned = false;
    try { // acknowledge anything queued while the bot was down
      const r = await call("getUpdates", { offset: -1, timeout: 0 });
      const last = r?.result?.at?.(-1);
      if (last) offset = last.update_id + 1;
    } catch { /* first poll will retry */ }
    // Shows the commands in Telegram's "/" menu.
    void call("setMyCommands", { commands: [
      ["status", "Live state, window, today's P/L"], ["pnl", "P/L today, 7 days, all time"], ["today", "Today's trades and losses"],
      ["trades", "Last 10 live trades"], ["arm", "Arm LIVE (asks for a code)"], ["disarm", "Stop new live entries"],
      ["kill", "Kill switch"], ["resetkill", "Clear the kill switch"], ["flatten", "Sell the open live position"],
      ["pause", "Pause all new entries"], ["resume", "Resume entries"], ["help", "List commands"],
    ].map(([command, description]) => ({ command, description })) }).catch(() => undefined);
    console.log("[telegram] commands on (send /help to your bot)");
    for (;;) {
      try {
        const r = await call("getUpdates", { offset, timeout: 30, allowed_updates: ["message"] }, 40_000);
        if (!r?.ok) {
          if (r?.error_code === 409 && !conflictWarned) {
            conflictWarned = true;
            console.warn("[telegram] another process is reading this bot's commands (HTTP 409)");
            alerts.send("⚠️ Two bots are reading Telegram commands with the same token. Set TELEGRAM_COMMANDS=false on the other one.");
          }
          await sleep(r?.error_code === 409 ? 60_000 : 5_000);
          continue;
        }
        for (const u of r.result ?? []) {
          offset = u.update_id + 1;
          if (u.message) await handle(u.message);
        }
      } catch {
        await sleep(5_000);
      }
    }
  })();
}
