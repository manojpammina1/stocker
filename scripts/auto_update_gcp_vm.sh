#!/usr/bin/env bash
# Hands-free 5-minute auto-updater for Stocker 24/7 Worker on Google Cloud VM.
# Fixes Audit Finding H13:
# - Tracks DEPLOYED_SHA separately from Git HEAD (failed builds ALWAYS retry).
# - Builds immutable SHA-tagged images while preserving stocker-worker:previous.
# - Verifies /health readiness (20s timeout); automatically rolls back to previous image on failure.
# - Enforces bounded Docker log rotation & memory caps for 1GB e2-micro VMs.

set -euo pipefail

REPO_DIR="${HOME}/stocker"
ENV_FILE="${REPO_DIR}/.env"
DEPLOYED_SHA_FILE="${HOME}/.stocker_deployed_sha"
LOCK_FILE="/tmp/stocker-auto-update.lock"
LOG_FILE="${HOME}/stocker-auto-update.log"

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  exit 0
fi

# Keep updater log bounded on 20GB e2-micro disk (N8)
if [ -f "${LOG_FILE}" ] && [ "$(wc -l < "${LOG_FILE}" 2>/dev/null || echo 0)" -gt 5000 ]; then
  tail -n 2000 "${LOG_FILE}" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "${LOG_FILE}"
fi

cd "${REPO_DIR}"
git fetch --quiet origin main

REMOTE_SHA="$(git rev-parse origin/main)"
DEPLOYED_SHA="$(cat "${DEPLOYED_SHA_FILE}" 2>/dev/null || echo '')"
LOCAL_SHA="$(git rev-parse HEAD)"

if [ -n "${DEPLOYED_SHA}" ] && [ "${DEPLOYED_SHA}" = "${REMOTE_SHA}" ] && [ "${LOCAL_SHA}" = "${REMOTE_SHA}" ]; then
  exit 0
fi

if [ -z "${DEPLOYED_SHA}" ]; then
  # First run after upgrade: always verify worker build when DEPLOYED_SHA is unknown
  BASE_DIFF_SHA="${LOCAL_SHA}"
  WORKER_CHANGED="apps/worker/"
else
  BASE_DIFF_SHA="${DEPLOYED_SHA}"
  WORKER_CHANGED="$(git diff --name-only "${BASE_DIFF_SHA}" "${REMOTE_SHA}" -- apps/worker/ 2>/dev/null || echo 'apps/worker/')"
fi
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Syncing ${BASE_DIFF_SHA:0:7} -> ${REMOTE_SHA:0:7}" >> "${LOG_FILE}"

git pull --ff-only origin main >> "${LOG_FILE}" 2>&1

if [ -z "${WORKER_CHANGED}" ]; then
  echo "${REMOTE_SHA}" > "${DEPLOYED_SHA_FILE}"
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Frontend/docs only change; skipping worker restart." >> "${LOG_FILE}"
  exit 0
fi

NEW_TAG="stocker-worker:${REMOTE_SHA:0:12}"
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Worker changed; building ${NEW_TAG}..." >> "${LOG_FILE}"

if ! timeout 600 sudo docker build -t "${NEW_TAG}" "${REPO_DIR}/apps/worker" >> "${LOG_FILE}" 2>&1; then
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: Docker build failed; keeping running container untouched and will retry." >> "${LOG_FILE}"
  exit 1
fi

# Preserve current working image for automatic rollback
if sudo docker image inspect stocker-worker:latest >/dev/null 2>&1; then
  sudo docker tag stocker-worker:latest stocker-worker:previous || true
fi

STATE_DIR="/var/lib/stocker-worker-state"
sudo mkdir -p "${STATE_DIR}"
# R10: Ensure non-root container user (worker, UID 1000) can atomically write Finnhub rate-limit state!
sudo chown -R 1000:1000 "${STATE_DIR}"
sudo chmod 0755 "${STATE_DIR}"

run_container() {
  local img="$1"
  local sha_env="${2:-unknown}"
  sudo docker rm -f stocker-worker >/dev/null 2>&1 || true
  sudo docker run -d \
    --name stocker-worker \
    --restart unless-stopped \
    --memory=650m \
    --memory-swap=1g \
    --log-driver json-file \
    --log-opt max-size=10m \
    --log-opt max-file=3 \
    --env-file "${ENV_FILE}" \
    -v "${STATE_DIR}:${STATE_DIR}" \
    -e "FINNHUB_RATE_LIMIT_STATE_FILE=${STATE_DIR}/finnhub_rl.json" \
    -e "STOCKER_GIT_SHA=${sha_env}" \
    -p 127.0.0.1:8000:8000 \
    "${img}" >> "${LOG_FILE}" 2>&1
}

wait_ready() {
  local expected_sha="$1"
  # R11: Bounded 30s startup grace period verifying HTTP 200, "status":"ready", AND matching git_sha!
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    sleep 2
    local body
    body="$(curl -fsS --max-time 4 "http://127.0.0.1:8000/ready?expected_sha=${expected_sha}" 2>/dev/null || true)"
    if echo "${body}" | grep -q '"status":"ready"' && echo "${body}" | grep -q "\"git_sha\":\"${expected_sha}\""; then
      return 0
    fi
  done
  return 1
}

# H13 & N8: Verify strict /ready + matching expected Git SHA before recording DEPLOYED_SHA!
if run_container "${NEW_TAG}" "${REMOTE_SHA}" && wait_ready "${REMOTE_SHA}"; then
  sudo docker tag "${NEW_TAG}" stocker-worker:latest
  echo "${REMOTE_SHA}" > "${DEPLOYED_SHA_FILE}"
  HEALTH="$(curl -fsS http://127.0.0.1:8000/ready || echo 'READY')"
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Deploy SUCCESS (${NEW_TAG}). Ready: ${HEALTH}" >> "${LOG_FILE}"
  # Prune old SHA tags (keep latest, previous, and current NEW_TAG) + dangling layers
  for old_tag in $(sudo docker images --format '{{.Repository}}:{{.Tag}}' stocker-worker 2>/dev/null || true); do
    case "${old_tag}" in
      "stocker-worker:latest"|"stocker-worker:previous"|"${NEW_TAG}"|"stocker-worker:<none>")
        ;;
      *)
        sudo docker rmi "${old_tag}" >/dev/null 2>&1 || true
        ;;
    esac
  done
  sudo docker image prune -f >/dev/null 2>&1 || true
else
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: ${NEW_TAG} failed readiness/SHA check! Rolling back to stocker-worker:previous..." >> "${LOG_FILE}"
  if sudo docker image inspect stocker-worker:previous >/dev/null 2>&1; then
    PREV_SHA="${DEPLOYED_SHA:-previous}"
    if run_container "stocker-worker:previous" "${PREV_SHA}" && wait_ready "${PREV_SHA}"; then
      echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Rollback SUCCESS (stocker-worker:previous ready)." >> "${LOG_FILE}"
    else
      echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] CRITICAL: Rollback container also failed readiness check!" >> "${LOG_FILE}"
    fi
  fi
  exit 1
fi
