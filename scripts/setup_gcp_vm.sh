#!/usr/bin/env bash
# One-time setup script for Stocker 24/7 Worker on a Google Cloud Always-Free e2-micro VM.
# Sets up Docker + auto-restarting stocker-worker container + free automatic HTTPS via Caddy & sslip.io.
#
# Prerequisites on the VM:
#   1. Copy your .env values into ~/stocker/.env
#   2. Run: bash ~/stocker/scripts/setup_gcp_vm.sh

set -euo pipefail

REPO_DIR="${STOCKER_VM_HOME:-$HOME}/stocker"
ENV_FILE="${REPO_DIR}/.env"

if [ ! -f "${ENV_FILE}" ]; then
  echo "ERROR: ${ENV_FILE} not found."
  echo "Create it first with: nano ${ENV_FILE}"
  exit 1
fi

echo "==> [1/5] Installing Docker & Caddy (if needed)..."
sudo apt-get update -y
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get install -y docker.io
  sudo systemctl enable --now docker
fi

if ! command -v caddy >/dev/null 2>&1; then
  sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg --yes
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y caddy
fi

source "${REPO_DIR}/scripts/worker_runtime.sh"
CURRENT_SHA="$(git -C "${REPO_DIR}" rev-parse HEAD)"
install_worker_revision "${CURRENT_SHA}"
echo "${CURRENT_SHA}" > "${STOCKER_VM_HOME:-$HOME}/.stocker_synced_sha"

echo "==> [4/5] Configuring automatic HTTPS via Caddy + sslip.io..."
PUBLIC_IP="$(curl -s -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip || curl -s https://api.ipify.org)"
DOMAIN="${PUBLIC_IP//./-}.sslip.io"

sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:8000
}
EOF

sudo systemctl enable --now caddy
sudo systemctl reload caddy

echo "==> [5/6] Installing 5-minute hands-free GitHub auto-updater..."
chmod +x "${REPO_DIR}/scripts/auto_update_gcp_vm.sh"

sudo tee /etc/systemd/system/stocker-auto-update.service >/dev/null <<EOF
[Unit]
Description=Stocker 24/7 Worker Auto-Updater from GitHub main
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=${USER}
Environment=HOME=${HOME}
ExecStart=/usr/bin/env bash ${REPO_DIR}/scripts/auto_update_gcp_vm.sh
EOF

sudo tee /etc/systemd/system/stocker-auto-update.timer >/dev/null <<EOF
[Unit]
Description=Check GitHub every 5 minutes for Stocker worker updates

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Unit=stocker-auto-update.service

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now stocker-auto-update.timer

echo ""
echo "================================================================"
echo "SUCCESS! Stocker 24/7 Worker is READY (SHA ${CURRENT_SHA:0:7}, 5-min auto-updates)!"
echo "Copy this HTTPS URL and paste it to connect Vercel:"
echo "  https://${DOMAIN}"
echo "================================================================"
