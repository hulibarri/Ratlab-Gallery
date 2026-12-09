#!/bin/bash
# Signed owner calls to the orchestrator (signature v2: HMAC(ORCH_KEY, ts.METHOD.path.body), nonce in every POST).
# usage: orch.sh status | orch.sh control '{"action":"start","minutes":5}'      (ORCH_KEY in the environment; never printed)
set -u
# Target from sc-orchestrator/TARGET.txt (staging | production). Production uses PROD_ORCH_KEY and never a staging key.
TARGET=$(tr -d '[:space:]' < "$(dirname "$0")/../TARGET.txt" 2>/dev/null || echo staging)
if [ "$TARGET" = production ]; then ORCH_KEY=${PROD_ORCH_KEY:?PROD_ORCH_KEY missing}; U=${ORCH_URL:-https://sc-orch.ratlabgolf.com}
else U=${ORCH_URL:-https://sc-orch-staging.ratlabgolf.com}; fi
TS=$(date +%s%3N)
sig() { printf '%s' "$1" | openssl dgst -sha256 -hmac "$ORCH_KEY" -hex | awk '{print $NF}'; }
if [ "$1" = status ]; then
  curl -s -m 30 -H "X-RL-V: 2" -H "X-RL-Ts: $TS" -H "X-RL-Sig: $(sig "$TS.GET./status.")" "$U/status"
else
  B=$(printf '%s' "$2" | sed "s/}\$/,\"by\":\"${BY:-workflow}\",\"nonce\":\"${BY:-wf}-$TS-$RANDOM$RANDOM\"}/")
  curl -s -m 60 -X POST -H 'content-type: application/json' -H "X-RL-V: 2" -H "X-RL-Ts: $TS" -H "X-RL-Sig: $(sig "$TS.POST./control.$B")" --data "$B" "$U/control"
fi
echo
