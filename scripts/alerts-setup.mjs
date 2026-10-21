// Telegram phone alerts: checks the bot token, finds your chat id (writes it to .env when there is exactly one),
// and sends a test message.   Usage: npm run alerts:setup
import fs from "node:fs";

const envText = fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "";
const get = (k) => envText.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
const token = get("TELEGRAM_BOT_TOKEN");
let chatId = get("TELEGRAM_CHAT_ID");
const name = get("ALERT_BOT_NAME") || `SAMMY :${get("DASHBOARD_PORT") || "8787"}`;

if (!token) {
  console.log(`No TELEGRAM_BOT_TOKEN in .env yet. To get one:
  1. In Telegram, open @BotFather, send /newbot and follow the steps.
  2. Paste the token it gives you into .env as TELEGRAM_BOT_TOKEN=...
  3. Open your new bot in Telegram and press START (or send it any message).
  4. Run npm run alerts:setup again.`);
  process.exit(1);
}
const api = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  return r.json();
};

const me = await api("getMe").catch(() => ({ ok: false, description: "network error" }));
if (!me.ok) { console.log(`Telegram rejected TELEGRAM_BOT_TOKEN (${me.description ?? "unknown error"}). Check it in .env.`); process.exit(1); }
console.log(`Token OK: bot @${me.result.username}`);

if (!chatId) {
  const upd = await api("getUpdates");
  const chats = new Map();
  for (const u of upd.result ?? []) {
    const c = u.message?.chat ?? u.my_chat_member?.chat;
    if (c) chats.set(String(c.id), c.title ?? [c.first_name, c.last_name].filter(Boolean).join(" ") ?? c.username);
  }
  if (!chats.size) { console.log(`No messages found. Open @${me.result.username} in Telegram, press START, then run this again.`); process.exit(1); }
  if (chats.size > 1) {
    console.log("Several chats found; put the right one in .env as TELEGRAM_CHAT_ID=...");
    for (const [id, who] of chats) console.log(`  ${id}  ${who}`);
    process.exit(1);
  }
  chatId = [...chats.keys()][0];
  const line = `TELEGRAM_CHAT_ID=${chatId}`;
  const next = /^TELEGRAM_CHAT_ID=.*$/m.test(envText) ? envText.replace(/^TELEGRAM_CHAT_ID=.*$/m, line) : envText.replace(/\s*$/, "") + `\n${line}\n`;
  fs.writeFileSync(".env", next);
  console.log(`Chat found (${[...chats.values()][0]}); saved ${line} to .env`);
}

const sent = await api("sendMessage", { chat_id: chatId, text: `${name} · ✅ Test alert: phone alerts are working. Restart the bot to turn them on.` });
console.log(sent.ok ? "Test message sent. Check your phone, then restart the bot." : `Sending failed: ${sent.description}`);
process.exit(sent.ok ? 0 : 1);
