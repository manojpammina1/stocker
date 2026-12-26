#!/usr/bin/env bash
# Hands-free 5-minute auto-updater for Stocker 24/7 Worker on Google Cloud VM.
# Checks GitHub origin/main; if apps/worker/ changed, rebuilds & restarts the container cleanly
# and prunes dangling Docker layers so the 20GB Always-Free disk stays lean.

set -euo pipefail

REPO_DIR="${HOME}/stocker"
ENV_FILE="${REPO_DIR}/.env"
LOCK_FILE="/tmp/stocker-auto-update.lock"
LOG_FILE="${HOME}/stocker-auto-update.log"

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  exit 0
fi

cd "${REPO_DIR}"
git fetch --quiet origin main

LOCAL_SHA="$(git rev-parse HEAD)"
REMOTE_SHA="$(git rev-parse origin/main)"

if [ "${LOCAL_SHA}" = "${REMOTE_SHA}" ]; then
  exit 0
fi

WORKER_CHANGED="$(git diff --name-only "${LOCAL_SHA}" "${REMOTE_SHA}" -- apps/worker/ || true)"
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Updating ${LOCAL_SHA:0:7} -> ${REMOTE_SHA:0:7}" >> "${LOG_FILE}"

git pull --ff-only origin main >> "${LOG_FILE}" 2>&1

if [ -z "${WORKER_CHANGED}" ]; then
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Frontend/docs only change; skipping worker restart." >> "${LOG_FILE}"
  exit 0
fi

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Worker files changed; rebuilding Docker container..." >> "${LOG_FILE}"
sudo docker build -t stocker-worker:latest "${REPO_DIR}/apps/worker" >> "${LOG_FILE}" 2>&1
sudo docker rm -f stocker-worker >/dev/null 2>&1 || true
sudo docker run -d \
  --name stocker-worker \
  --restart unless-stopped \
  --env-file "${ENV_FILE}" \
  -p 127.0.0.1:8000:8000 \
  stocker-worker:latest >> "${LOG_FILE}" 2>&1

sleep 5
HEALTH="$(curl -fsS http://127.0.0.1:8000/health || echo 'HEALTH_CHECK_FAILED')"
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Restart complete. Health: ${HEALTH}" >> "${LOG_FILE}"

# Keep Always-Free 20GB disk tidy by pruning old unused layers
sudo docker image prune -f >/dev/null 2>&1 || true
