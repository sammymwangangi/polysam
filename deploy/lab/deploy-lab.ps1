# Deploys the PAPER-ONLY SAMMY lab to sammy-bot: SAMMY on BTC 5m, SAMMY on ETH 15m, and the market-making simulator.
# It never loads a wallet key and never sends an order. The live bot (~/sammy, service sammy-a) is not touched or restarted.
# What it creates on the server: ~/sammy-lab (code + run/btc5, run/eth15, run/mm) and three services that start on boot:
#   sammy-lab-btc5 (dashboard port 8491), sammy-lab-eth15 (8492), sammy-lab-mm (8493), each capped at 20-25% CPU,
#   low priority and a memory limit, so the live bot always comes first.
# Run from the project folder:  powershell -ExecutionPolicy Bypass -File deploy\lab\deploy-lab.ps1
# Re-run it to update the lab after code changes. Stop the lab:
#   gcloud.cmd compute ssh limitlesssoftwares@sammy-bot --zone europe-west6-a --command "sudo systemctl disable --now sammy-lab-btc5 sammy-lab-eth15 sammy-lab-mm"
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$tmp = Join-Path $env:TEMP "sammy-lab-deploy"
New-Item -ItemType Directory -Force $tmp | Out-Null
tar.exe -czf "$tmp\sammy-lab.tgz" -C "$repo" src public package.json tsconfig.json
foreach ($f in "lab-setup.sh", "lab-env-btc5", "lab-env-eth15", "lab-env-mm") { Copy-Item (Join-Path $PSScriptRoot $f) $tmp -Force }
gcloud.cmd compute scp --zone europe-west6-a "$tmp\sammy-lab.tgz" "$tmp\lab-setup.sh" "$tmp\lab-env-btc5" "$tmp\lab-env-eth15" "$tmp\lab-env-mm" "limitlesssoftwares@sammy-bot:/tmp/"
gcloud.cmd compute ssh limitlesssoftwares@sammy-bot --zone europe-west6-a --command "tr -d '\r' < /tmp/lab-setup.sh | bash"
