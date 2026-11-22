#!/bin/bash
# Run by deploy-lab.ps1. Stop the lab any time: sudo systemctl disable --now sammy-lab-btc5 sammy-lab-eth15 sammy-lab-mm
# SAMMY lab: paper-only engines in ~/sammy-lab, separate from the live bot in ~/sammy. No wallet keys, no Telegram.
set -e
H=/home/limitlesssoftwares; L=$H/sammy-lab
mkdir -p $L && cd $L
tar xzf /tmp/sammy-lab.tgz
[ -e node_modules ] || ln -s $H/sammy/node_modules node_modules
# Settings are (re)written on every deploy; Windows line endings are stripped.
for d in btc5 eth15 mm; do mkdir -p run/$d; tr -d '\r' < /tmp/lab-env-$d > run/$d/.env; done
unit() { # name, dir, entry, description, cpu quota, memory max
cat <<U | sudo tee /etc/systemd/system/$1.service >/dev/null
[Unit]
Description=$4 (PAPER ONLY, no wallet)
After=network-online.target
Wants=network-online.target

[Service]
User=limitlesssoftwares
WorkingDirectory=$L/run/$2
ExecStart=$H/sammy/node_modules/.bin/tsx $L/src/$3
Restart=always
RestartSec=10
TimeoutStopSec=15
# The live bot (sammy-a) always comes first: low priority and hard caps for the lab.
Nice=10
CPUWeight=20
CPUQuota=$5
MemoryMax=$6

[Install]
WantedBy=multi-user.target
U
}
unit sammy-lab-btc5 btc5 server.ts "SAMMY lab: BTC 5m paper" 25% 700M
unit sammy-lab-eth15 eth15 server.ts "SAMMY lab: ETH 15m paper" 20% 700M
unit sammy-lab-mm mm mm/mmServer.ts "SAMMY lab: market-making paper" 20% 400M
cat > $L/report.sh <<'R'
#!/bin/bash
# Lab reports: ./report.sh mm | btc5 | eth15   (extra args are passed on, e.g. --all-hours)
L=/home/limitlesssoftwares/sammy-lab; T=/home/limitlesssoftwares/sammy/node_modules/.bin/tsx; w=$1; shift
case $w in
  mm) cd $L/run/mm && $T $L/src/mm/mmReport.ts "$@";;
  btc5|eth15) cd $L/run/$w && $T $L/src/report.ts "$@";;
  *) echo "usage: $0 mm|btc5|eth15";;
esac
R
chmod +x $L/report.sh
sudo systemctl daemon-reload
sudo systemctl enable sammy-lab-btc5 sammy-lab-eth15 sammy-lab-mm
sudo systemctl restart sammy-lab-btc5 sammy-lab-eth15 sammy-lab-mm
sleep 25
for s in sammy-a sammy-lab-btc5 sammy-lab-eth15 sammy-lab-mm; do echo "$s: $(systemctl is-active $s)"; done
sudo journalctl -u sammy-lab-btc5 -u sammy-lab-eth15 -u sammy-lab-mm --since "-40s" --no-pager | tail -25
