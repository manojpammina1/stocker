# Shared by setup and updater. REPO_DIR and ENV_FILE are supplied by the caller.
wait_worker_ready() {
  local sha="$1" body
  for ((i=0; i<45; i++)); do
    body="$(curl -fsS --max-time 4 "http://127.0.0.1:8000/ready?expected_sha=${sha}" 2>/dev/null || true)"
    if [[ "$body" == *'"status":"ready"'* && "$body" == *"\"git_sha\":\"${sha}\""* ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

start_worker_image() {
  local image="$1" sha="$2" state_dir=/var/lib/stocker-worker-state
  sudo mkdir -p "$state_dir" || return 1
  sudo chown -R 1000:1000 "$state_dir" || return 1
  sudo chmod 0755 "$state_dir" || return 1
  sudo docker rm -f stocker-worker >/dev/null 2>&1 || true
  sudo docker run -d --name stocker-worker --restart unless-stopped \
    --memory=650m --memory-swap=1g --log-driver json-file \
    --log-opt max-size=10m --log-opt max-file=3 --env-file "$ENV_FILE" \
    -v "$state_dir:$state_dir" -e "FINNHUB_RATE_LIMIT_STATE_FILE=$state_dir/finnhub_rl.json" \
    -e "STOCKER_GIT_SHA=$sha" -p 127.0.0.1:8000:8000 "$image"
}

install_worker_revision() {
  local sha="$1" image="stocker-worker:${1:0:12}" prior_sha prior_image
  local marker="${STOCKER_VM_HOME:-$HOME}/.stocker_deployed_sha"
  prior_sha="$(cat "$marker" 2>/dev/null || true)"
  prior_image="$(sudo docker inspect --format '{{.Image}}' stocker-worker 2>/dev/null || true)"
  if [[ -n "$prior_image" ]]; then
    if [[ -z "$prior_sha" ]]; then
      prior_sha="$(sudo docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' stocker-worker | sed -n 's/^STOCKER_GIT_SHA=//p')"
    fi
    [[ -n "$prior_sha" ]] && wait_worker_ready "$prior_sha" || return 1
    sudo docker tag "$prior_image" stocker-worker:previous || return 1
  fi
  timeout 600 sudo docker build --build-arg "WORKER_REVISION=$sha" -t "$image" "$REPO_DIR/apps/worker" || return 1
  if start_worker_image "$image" "$sha" && wait_worker_ready "$sha"; then
    sudo docker tag "$image" stocker-worker:latest || return 1
    echo "$sha" > "$marker.tmp" && mv "$marker.tmp" "$marker"
  else
    if [[ -n "$prior_image" ]]; then
      start_worker_image stocker-worker:previous "$prior_sha" && wait_worker_ready "$prior_sha" || echo "Rollback failed readiness" >&2
    fi
    return 1
  fi
}
