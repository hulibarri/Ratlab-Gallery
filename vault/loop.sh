#!/usr/bin/env bash
# Check the store once a minute for ~10 minutes. The workflow fires every 5 min and
# queues behind the running job, so back-to-back runs give nonstop 1-minute checks.
set -u
cd "$(dirname "$0")/.."
END=$(( $(date +%s) + ${VAULT_LOOP_SECONDS:-570} ))
git config user.name "ratlab-vault"
git config user.email "ratlab-vault@users.noreply.github.com"
while :; do
  START=$(date +%s)
  (cd vault && node check.mjs) || echo "check failed"
  git add data/vault.enc.json
  if ! git diff --cached --quiet; then
    git commit -q -m "vault: update [skip ci]"
    for i in 1 2 3; do git pull -q --rebase --autostash && git push -q && break; sleep 3; done
  fi
  NEXT=$(( START + 60 ))
  [ "$NEXT" -ge "$END" ] && break
  NOW=$(date +%s); [ "$NEXT" -gt "$NOW" ] && sleep $(( NEXT - NOW ))
done
