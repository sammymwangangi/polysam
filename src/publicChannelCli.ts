import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { dailyCardInput, dailyPost, eatDay, parseSeasonStart, scoreboardPost, seasonTrades, sendChannelMessage, stats, tradePost, winCardInput } from "./publicChannel.js";
import { dailyCardSvg, renderPng, winCardSvg } from "./resultCards.js";
import type { LivePilotPosition } from "./types.js";

/**
 * Preview and test the public results channel without starting the bot.
 *
 *   npm run channel                          # preview: season so far, the last 5 trade posts, today's summary
 *   npm run channel -- --since=2026-10-28    # preview a different season start (EAT date)
 *   npm run channel -- --send-test           # post one test message to PUBLIC_CHANNEL_CHAT_ID (setup check)
 *   npm run channel -- --cards               # also save the latest win image and day image to data/cards/
 *   npm run channel -- --cards=C:/somewhere  # ... to another folder
 *
 * Reads data/live-pilot-state.json (read-only). On the server, run it from the bot folder.
 */
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

if (process.argv.includes("--send-test")) {
  if (!config.telegramBotToken || !config.publicChannelChatId) {
    console.error("Set TELEGRAM_BOT_TOKEN and PUBLIC_CHANNEL_CHAT_ID in .env first (the bot must be an admin of the channel).");
    process.exit(1);
  }
  const ok = await sendChannelMessage(`🔧 <b>${config.publicBrand}</b>: channel connected. Results from every real-money trade will appear here after each market settles.`);
  console.log(ok ? `Posted a test message to ${config.publicChannelChatId}.` : "Telegram refused the post: add the bot to the channel as an admin with 'Post messages', and check PUBLIC_CHANNEL_CHAT_ID (@name or -100… id).");
  process.exit(ok ? 0 : 1);
}

const file = path.resolve("data", "live-pilot-state.json");
if (!fs.existsSync(file)) { console.error(`No ${file}: run this in the bot folder.`); process.exit(1); }
const positions = (JSON.parse(fs.readFileSync(file, "utf8")).positions ?? []) as LivePilotPosition[];

const savedFile = path.resolve("data", "public-channel-state.json");
const saved = fs.existsSync(savedFile) ? JSON.parse(fs.readFileSync(savedFile, "utf8")) as { seasonStartMs?: number } : undefined;
const seasonStartMs = parseSeasonStart(arg("since") ?? "") ?? parseSeasonStart(config.publicSeasonStart) ?? saved?.seasonStartMs ?? Date.now();

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const all = seasonTrades(positions, seasonStartMs);
const st = stats(all);
console.log(`${config.publicSeasonName} since ${eatDay(seasonStartMs)} (EAT) · ${config.publicUnits} mode · channel ${config.publicChannelChatId || "(not set)"}`);
console.log(`${st.n} settled live trades · ${st.wins}W ${st.losses}L · ${st.n ? ((st.wins / st.n) * 100).toFixed(1) : "0"}% · ${st.units >= 0 ? "+" : ""}${st.units.toFixed(2)}u · ${st.usd >= 0 ? "+" : ""}$${st.usd.toFixed(2)} on $${st.staked.toFixed(0)} staked`);
console.log("\n--- last trade posts ---");
const from = Math.max(0, all.length - 5);
if (!all.length) console.log("(no settled live trades in this season yet)");
for (let i = from; i < all.length; i++) console.log(`\n${plain(tradePost(all[i], stats(all.slice(0, i + 1))))}`);
console.log("\n--- daily summary (today) ---\n");
console.log(plain(dailyPost(eatDay(Date.now()), all, seasonStartMs, config.publicShowWallet ? config.polymarketWalletAddress || undefined : undefined)));
console.log("\n--- pinned scoreboard ---\n");
console.log(plain(scoreboardPost(all, seasonStartMs, Date.now())));
if (config.publicWaitlistUrl) console.log(`[button] ${config.publicWaitlistText} → ${config.publicWaitlistUrl}`);

const cardsArg = process.argv.find((a) => a === "--cards" || a.startsWith("--cards="));
if (cardsArg) {
  const dir = path.resolve(cardsArg.includes("=") ? cardsArg.split("=").slice(1).join("=") : path.join("data", "cards"));
  fs.mkdirSync(dir, { recursive: true });
  const handle = config.publicHandle || (config.publicChannelChatId.startsWith("@") ? `t.me/${config.publicChannelChatId.slice(1)}` : "");
  const lastWin = all.map((t, i) => [t, i] as const).filter(([t]) => t.pnl > 0).at(-1);
  const lastDay = all.length ? eatDay(all.at(-1)!.openedMs) : undefined;
  const dayCard = lastDay ? dailyCardInput(lastDay, all, handle) : undefined;
  const jobs: [string, string | undefined][] = [
    ["win.png", lastWin ? winCardSvg(winCardInput(lastWin[0], stats(all.slice(0, lastWin[1] + 1)), handle)) : undefined],
    ["daily.png", dayCard ? dailyCardSvg(dayCard) : undefined],
  ];
  console.log("\n--- images ---");
  for (const [name, svg] of jobs) {
    if (!svg) { console.log(`${name}: nothing to draw yet (no ${name === "win.png" ? "win" : "trades"} this season; try --since=2026-10-28)`); continue; }
    const png = await renderPng(svg);
    if (!png) { console.log("Images are off: the renderer is not installed (run npm install)."); break; }
    fs.writeFileSync(path.join(dir, name), png);
    console.log(`${path.join(dir, name)} (${Math.round(png.length / 1024)} KB)`);
  }
}
