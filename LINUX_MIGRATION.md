# Run SAMMY on Linux

These instructions assume Ubuntu or Debian and Bash. They use
`feat/business-phase1`, the branch containing the SAMMY changes pushed on
22 November 2026. Run SAMMY as your normal Linux user.

If you are moving only your development PC to Linux while SAMMY keeps running
on GCP, use [Develop in VS Code and deploy to GCP](#develop-in-vs-code-and-deploy-to-gcp).
The local bot startup and state restoration steps below are for moving the bot
itself to a new machine; they are not required just to edit code or view GCP.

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

## Develop in VS Code and deploy to GCP

The workflow is **edit on your PC -> commit and push to GitHub -> update the GCP
checkout -> restart the GCP service**. Pushing to GitHub alone does not update the
running VM. Your existing GCP deployment uses:

| Setting | Value |
| --- | --- |
| VM | `sammy-bot` |
| Zone | `europe-west6-a` |
| SSH user | `limitlesssoftwares` |
| App directory | `/home/limitlesssoftwares/sammy` |
| Trading service | `sammy-a` |
| Dashboard port | `8484` |
| Development branch | `feat/business-phase1` |

These values come from the existing deployment scripts. Verify the service
configuration before updating an existing VM. This section documents commands
for you to run; adding this guide does not deploy anything to GCP.

### Prepare your Linux PC once

Install Git and Node.js using section 2. Install VS Code and the
[Google Cloud CLI](https://cloud.google.com/sdk/docs/install-sdk) for your Linux
distribution, then authenticate and select the GCP project containing the VM:

```bash
gcloud init
gcloud config get-value project

git clone --branch feat/business-phase1 \
  https://github.com/sammymwangangi/polysam.git "$HOME/sammy"
cd "$HOME/sammy"
npm ci
code .
```

If you already cloned `~/sammy`, use that checkout instead of cloning again.
GitHub authentication for pushing from your PC is separate from `gcloud init`;
use your GitHub credential manager or SSH credentials. A private repository also
requires GitHub read access from the VM for `git fetch`.

### Edit, validate, commit, and push on your PC

Use VS Code's integrated Bash terminal from the project directory. Replace the
example filenames and commit message with your actual changes:

```bash
cd "$HOME/sammy"
git branch --show-current
git status --short

# Before editing, update this branch if the working tree is clean.
git pull --ff-only origin feat/business-phase1

# Make and save your edits in VS Code, then validate them.
npm run typecheck
npm run build
npm run test:mm
npm run test:sammy-entry
npm run test:settlement-entry
node --import tsx --test tests/dashboard-stream.test.ts

git diff
git add -- src/your-changed-file.ts public/your-changed-file.js
git diff --cached
git commit -m "Describe your SAMMY change"
git push origin feat/business-phase1
git rev-parse HEAD
```

Confirm the branch is `feat/business-phase1` before pulling or pushing. Stage
only the files you intend to deploy. Keep `.env`, current ledgers, and backups out
of commits. Note the commit hash printed by the last command.

### Inspect the existing GCP installation

Connect from a separate PC terminal using
[`gcloud compute ssh`](https://cloud.google.com/sdk/gcloud/reference/compute/ssh):

```bash
gcloud compute ssh limitlesssoftwares@sammy-bot --zone europe-west6-a
```

Run these commands **inside the VM**:

```bash
cd /home/limitlesssoftwares/sammy
sudo systemctl show sammy-a -p User -p WorkingDirectory -p ExecStart
git rev-parse --show-toplevel
git status --short
git branch --show-current
git remote -v
```

Confirm that `WorkingDirectory` is the app directory above, that the checkout
belongs to this project, and that `origin` points to
`sammymwangangi/polysam`. If the server directory is not a Git checkout, stop here:
the Git update commands below do not apply to a copied-code installation. Do not
run `git init` over the running installation to force them to work.

If `git status --short` shows changes, review and reconcile them before updating.
Earlier deployments preserved custom production browser edits, so do not discard
server changes with `git reset --hard` or `git clean`. If the VM uses another
branch, review its differences before intentionally switching branches. The
deployment block below requires a clean checkout on `feat/business-phase1`.

Fetch and review the incoming change without changing the running code:

```bash
git fetch origin
git log --oneline HEAD..origin/feat/business-phase1
git diff --stat HEAD origin/feat/business-phase1
git diff HEAD origin/feat/business-phase1 -- src public package.json package-lock.json
```

This deploys everything between the VM's current commit and the branch tip,
including earlier pending commits. Review that full scope before proceeding.

### Update and restart on GCP

In the dashboard, disarm live trading and wait for open live and paper positions
to close before stopping the service. Keep it disarmed during deployment.

Run this block **inside the VM**. It checks the branch, fast-forward ancestry,
and working tree before stopping anything. It then backs up the installation,
preserving `.env` and runtime data, and updates the existing checkout:

```bash
(
  set -e
  cd /home/limitlesssoftwares/sammy

  test "$(git branch --show-current)" = "feat/business-phase1"
  test -z "$(git status --porcelain)"
  git fetch origin
  git merge-base --is-ancestor HEAD origin/feat/business-phase1
  previous_commit=$(git rev-parse HEAD)

  # Make Node.js available if this VM installed it through nvm.
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    . "$HOME/.nvm/nvm.sh"
    nvm use 24
  fi
  node -e 'if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1)'

  backup_dir="$HOME/sammy-backups/$(date -u +%Y%m%dT%H%M%SZ)"
  install -d -m 700 "$backup_dir"
  printf '%s\n' "$previous_commit" > "$backup_dir/previous-commit.txt"
  printf 'Backup directory: %s\n' "$backup_dir"

  sudo systemctl stop sammy-a
  # If a later command fails, SAMMY stays stopped: inspect the error first.
  tar --exclude='./node_modules' --exclude='./.git' \
    -czf "$backup_dir/installation.tar.gz" .
  chmod 600 "$backup_dir/installation.tar.gz"

  git merge --ff-only origin/feat/business-phase1
  npm ci
  npm run typecheck
  npm run build
  npm run test:mm
  npm run test:sammy-entry
  npm run test:settlement-entry
  node --import tsx --test tests/dashboard-stream.test.ts

  sudo systemctl start sammy-a
  git rev-parse HEAD
)
```

The backup contains secrets; keep it private. The existing `.env`, `data/`,
systemd configuration, and port 8484 stay in place. `npm run build` supports a
service that starts compiled files; source-based services pick up the updated
source when started. No systemd configuration change is needed for a normal code
update. If the service uses an absolute Node.js path, verify that executable is
also Node.js 24 or newer; changing your shell's nvm version does not change it.

Verify the deployment **inside the VM**:

```bash
sudo systemctl is-active sammy-a
sudo journalctl -u sammy-a -n 80 --no-pager
curl --fail --show-error http://127.0.0.1:8484/health
git rev-parse HEAD
```

Allow startup a few seconds before retrying the health request if needed. Compare
the VM commit hash with the one you pushed from your PC. Check the dashboard for
fresh feeds, preserved history, expected settings, and live-disarmed status before
arming again. The separate website and paper lab services are separate deployments;
this procedure updates the main `sammy-a` service only.

If validation fails, leave SAMMY stopped and inspect the error. The backup and
`previous-commit.txt` identify the prior installation. Do not restore old ledger
files over a running bot or after new trades have occurred.

### View the GCP dashboard from your PC

Run this in a PC terminal, not inside the VM:

```bash
gcloud compute ssh limitlesssoftwares@sammy-bot \
  --zone europe-west6-a \
  -- -N -L 8484:localhost:8484
```

Open **http://localhost:8484** and leave the tunnel terminal running. Press
**Ctrl+C** to close the tunnel; the GCP service keeps running. On Windows CMD,
your equivalent existing command is:

```cmd
gcloud.cmd compute ssh limitlesssoftwares@sammy-bot --zone europe-west6-a -- -N -L 8484:localhost:8484
```

You can edit code and push from your Linux PC without starting a second live bot
locally. GCP continues running SAMMY until you explicitly update and restart its
service.
