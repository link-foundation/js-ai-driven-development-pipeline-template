#!/usr/bin/env bash
set -eu
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
  status=0
  "$@" >"$log" 2>&1 || status=$?
  cat "$log"
  if [[ $status == 0 || $attempt == 3 ]] ||
    ! grep -Eq '(^|[^[:alnum:]_])(ENETUNREACH|ECONNRESET|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|E50[0234]|E429)($|[^[:alnum:]_])' "$log"; then
    exit "$status"
  fi
  echo "Transient npm install failure on attempt $attempt, retrying."
  sleep "$((attempt * 2))"
done
