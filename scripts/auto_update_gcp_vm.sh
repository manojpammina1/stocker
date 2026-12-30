#!/usr/bin/env bash
# Hands-free 5-minute auto-updater for Stocker 24/7 Worker on Google Cloud VM.
# Fixes Audit Finding H13:
# - Tracks DEPLOYED_SHA separately from Git HEAD (failed builds ALWAYS retry).
# - Builds immutable SHA-tagged images while preserving stocker-worker:previous.
# - Verifies /health readiness (20s timeout); automatically rolls back to previous image on failure.
# - Enforces bounded Docker log rotation & memory caps for 1GB e2-micro VMs.

set -euo pipefail

REPO_DIR="${STOCKER_VM_HOME:-$HOME}/stocker"
ENV_FILE="${REPO_DIR}/.env"
DEPLOYED_SHA_FILE="${STOCKER_VM_HOME:-$HOME}/.stocker_deployed_sha"
LOCK_FILE="${STOCKER_VM_HOME:-$HOME}/.stocker-auto-update.lock"
LOG_FILE="${STOCKER_VM_HOME:-$HOME}/stocker-auto-update.log"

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

source "${REPO_DIR}/scripts/worker_runtime.sh"
if [ "${LOCAL_SHA}" != "${REMOTE_SHA}" ]; then
  git merge --ff-only "${REMOTE_SHA}" >> "${LOG_FILE}" 2>&1
fi
[[ "$(git rev-parse HEAD)" == "${REMOTE_SHA}" ]]
echo "${REMOTE_SHA}" > "${STOCKER_VM_HOME:-$HOME}/.stocker_synced_sha"
if [[ -n "${DEPLOYED_SHA}" ]] && git diff --quiet "${DEPLOYED_SHA}" "${REMOTE_SHA}" -- apps/worker/; then
  wait_worker_ready "${DEPLOYED_SHA}" && exit 0
fi
install_worker_revision "${REMOTE_SHA}" >> "${LOG_FILE}" 2>&1
