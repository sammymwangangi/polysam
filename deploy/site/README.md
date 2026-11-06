# SAMMY website: landing page + terminal

`npm run site` serves:

| Path | What |
|---|---|
| `/` | Landing page: live Season record, how it works, rules, products, FAQ |
| `/terminal` | SAMMY Terminal (beta): every Polymarket crypto Up/Down market live |
| `/data/results.json`, `/data/watch.json` | Public snapshots the bot writes to `data/site/` (same facts as the channel) |
| `/api/markets` | Current Up/Down markets with tokens and price to beat (cached here) |

It is a separate process from the trading bot. Visitors' browsers read live prices (Chainlink 60 s average via
Polymarket's price stream) and order books straight from Polymarket, so visitors put almost no load on the server.
Nothing secret is served: no keys, no wallet (unless `PUBLIC_SHOW_WALLET=true`), no dollar amounts in units mode.

## Run it on the server

```bash
git pull && npm install
sudo cp deploy/site/sammy-site.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now sammy-site
curl -s http://127.0.0.1:8090/healthz      # -> ok
```

The bot (sammy-a) writes `data/site/*.json` every 20 s once it runs this version (`PUBLIC_SITE_EXPORT=true`, default).

## Make it public

The site listens on 127.0.0.1 only. Two ways to put it online, both free and without opening firewall ports:

**A. Quick demo link (no domain, 5 minutes).** Install `cloudflared` and run

```bash
cloudflared tunnel --url http://127.0.0.1:8090
```

It prints a random `https://….trycloudflare.com` link. Good for showing people this weekend; the link changes
every time it restarts.

**B. Your own domain (permanent).** Buy a domain (about $10 a year), add it to a free Cloudflare account, then create a
named tunnel (`cloudflared tunnel login`, `cloudflared tunnel create sammy`, route `yourdomain.com` to
`http://127.0.0.1:8090`) and install it as a service (`sudo cloudflared service install`). Cloudflare gives HTTPS
and absorbs traffic spikes, so a busy day on the website never reaches the bot.

## Settings (.env)

```
SITE_PORT=8090
SITE_HOST=127.0.0.1
SITE_COINS=btc,eth,sol,xrp,doge,bnb
SITE_WINDOWS=5,15
PUBLIC_SITE_EXPORT=true
```
