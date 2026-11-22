# Run SAMMY on Linux

These instructions assume Ubuntu or Debian and Bash. They use
`feat/business-phase1`, the branch containing the SAMMY changes pushed on
22 November 2026. Run SAMMY as your normal Linux user.

## 1. Back up the current Windows installation

Your saved `.env` contains your keys and strategy settings. Also transfer the
current `data/` folder: it contains the paper ledger, live pilot state, persistent
kill-switch state, and Telegram posting state. Cloning GitHub does not restore
these current runtime files. The `lab/` folder preserves your experiment history.

Stop SAMMY and its research supervisors on Windows before taking the final
backup. Keep the old installation stopped when starting the Linux installation
so both machines do not trade or process Telegram commands simultaneously.

From PowerShell in the Windows project directory:

```powershell
tar -czf sammy-state.tar.gz data lab
```

Securely transfer this archive and your saved `.env` to Linux. The commands below
assume both are in `~/Downloads/`. Keep these backups private; do not commit them.

## 2. Install Node.js 24 and system tools

SAMMY requires Node.js 24 or newer. Install Node.js 24 using
[nvm's documented installation method](https://github.com/nvm-sh/nvm/tree/v0.40.3#installing-and-updating):

```bash
sudo apt update
sudo apt install -y git curl ca-certificates build-essential tmux

curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash

export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"

nvm install 24
nvm alias default 24
nvm use 24

node --version
npm --version
```

## 3. Clone SAMMY and restore settings and history

```bash
git clone --branch feat/business-phase1 \
  https://github.com/sammymwangangi/polysam.git "$HOME/sammy"

cd "$HOME/sammy"

install -m 600 "$HOME/Downloads/.env" .env
tar -xzf "$HOME/Downloads/sammy-state.tar.gz"

# Windows supervisor PIDs are not valid on the new machine.
rm -f lab/sammy-research.pid lab/sammy-settlement.pid lab/mm-supervisor.pid

npm ci
npm run typecheck
npm run build
```

Install dependencies fresh on Linux. Do not copy Windows `node_modules`, `dist`,
or Python virtual environments. Run the remaining commands from `~/sammy`;
SAMMY loads `.env` and runtime data relative to its working directory.

## 4. Check and start SAMMY

If your saved settings use the live account, run the read-only readiness check:

```bash
npm run live:check
```

This checks live readiness without placing market orders. Review any reported
issues before arming live trading.

Start the dashboard and trading engine:

```bash
DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=8787 npm start
```

Open **http://127.0.0.1:8787** on the Linux machine. The command explicitly selects
localhost and port 8787, overriding those two settings in `.env`. Other saved
settings remain in effect. Every process starts with live trading disarmed;
verify the restored account, history, and settings before arming it.

For a remote Linux server, run this on your own computer, replacing the username
and server address, then open the same localhost URL on your own computer:

```bash
ssh -N -L 8787:127.0.0.1:8787 YOUR_USER@YOUR_SERVER
```

Leave the SSH tunnel running while using the dashboard.

## 5. Keep SAMMY running after disconnecting

Stop the foreground SAMMY process with **Ctrl+C**, then create a tmux session:

```bash
cd "$HOME/sammy"
tmux new -s sammy
DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=8787 npm start
```

Detach by pressing **Ctrl+B**, releasing both keys, then pressing **D**.
Reconnect with:

```bash
tmux attach -t sammy
```

To stop SAMMY, reconnect and press **Ctrl+C**. This setup survives terminal or SSH
disconnection, but does not automatically restart SAMMY after a reboot or crash.
After a reboot, repeat the tmux startup commands. If Node.js is unavailable in a
new terminal, load nvm again with `. "$HOME/.nvm/nvm.sh"` and run `nvm use 24`.

## Optional: paper research engines

Run any desired experiment from `~/sammy`, in its own terminal or tmux session:

```bash
# Control versus selective entry, dashboards on ports 8501 and 8502.
npm run paper:sammy-compare

# Settlement control versus model, dashboards on ports 8503 and 8504.
npm run paper:sammy-settlement

# Guarded market-maker paper evaluation; remains attached to this terminal.
npm run lab -- mm3
```

The two comparison launchers start background supervisors and print their PIDs
and log paths. Start each comparison only once. The lab engines use their own
paper settings and data under `lab/run/`.

## Optional: forex research

The main SAMMY bot does not need Python. Forex npm shortcuts currently reference
Windows executables; invoke the Python scripts directly on Linux instead:

```bash
cd "$HOME/sammy"
sudo apt install -y python3-venv
python3 -m venv .venv-forex
.venv-forex/bin/python -m pip install -r scripts/forex-requirements.txt

# Example report command; requires the corresponding research input data.
.venv-forex/bin/python scripts/forex-backtest.py
```

Downloaded price caches and tick data are ignored by Git. Transfer those
separately if you want to reuse them; otherwise fetch the required research data
again before generating reports.
