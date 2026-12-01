#!/usr/bin/env bash
#
# Renders azure/containerapp.yaml into azure/containerapp.local.yaml, filling
# every __TOKEN__ from the environment.
#
# The output holds real secret values, so it is gitignored. The template is not.
#
#   bash azure/render.sh
#
# Fails loudly on a missing variable rather than shipping the literal token to
# Azure, where it would surface later as an unreachable database or a container
# that will not start.
set -euo pipefail

cd "$(dirname "$0")/.."
TEMPLATE=azure/containerapp.yaml
OUT=azure/containerapp.local.yaml

VARS=(
  LOCATION ENV_ID ACR ACR_PASSWORD TAG IMAGE_REPO SHARE
  DATABASE_URL REDIS_URL
  JWT_ACCESS_SECRET JWT_REFRESH_SECRET CRM_SECRET_KEY
  WEB_ORIGIN PUBLIC_BASE_URL
  ELEVENLABS_API_KEY ELEVENLABS_AGENT_ID
  ELEVENLABS_BRIDGE_SECRET ELEVENLABS_WEBHOOK_SECRET
)

# LOCATION is spelled LOC in the runbook's exports, because that is what reads
# naturally next to RG. Accept either rather than making the two disagree.
: "${LOCATION:=${LOC:-}}"

# The shared voice host — optional. With a key it becomes the deployment-wide
# fallback; without one the Dograh lines are dropped from the output and centres
# use the Dograh saved on the platform page instead.
: "${DOGRAH_BASE_URL:=https://voice.hirestella.ai}"
# The "gemma 26b" connection on voice.hirestella.ai: quantised Gemma 26B, which
# schedules on L40S/A100 instead of waiting for an H100. See env.ts.
: "${DOGRAH_AGENT_LLM_CONNECTION:=15dd7b55-6c38-405e-b246-76e2d4ea4448}"

missing=()
for v in "${VARS[@]}"; do
  [[ -n "${!v:-}" ]] || missing+=("$v")
done
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "render.sh: not set — ${missing[*]}" >&2
  echo "See AZURE-DEPLOY.md; every one of these is exported by steps 0-5." >&2
  exit 1
fi

cp "$TEMPLATE" "$OUT"
if [[ -n "${DOGRAH_API_KEY:-}" ]]; then
  VARS+=(DOGRAH_BASE_URL DOGRAH_API_KEY DOGRAH_AGENT_LLM_CONNECTION)
else
  # Drop every line from a "dograh:begin" marker to its "dograh:end".
  OUT="$OUT" python3 - <<'PY'
import os, pathlib, re
p = pathlib.Path(os.environ['OUT'])
p.write_text(re.sub(r'(?ms)^[ \t]*# dograh:begin.*?^[ \t]*# dograh:end[^\n]*\n', '', p.read_text()))
PY
fi
for v in "${VARS[@]}"; do
  # Python rather than sed: these values contain /, +, = and & from base64 and
  # from connection strings, and every one of those is special to sed in either
  # the pattern or the replacement.
  TOKEN="__${v}__" VALUE="${!v}" OUT="$OUT" python3 - <<'PY'
import os, pathlib
p = pathlib.Path(os.environ['OUT'])
p.write_text(p.read_text().replace(os.environ['TOKEN'], os.environ['VALUE']))
PY
done

if grep -q '__[A-Z_]\+__' "$OUT"; then
  echo "render.sh: unreplaced tokens remain in $OUT:" >&2
  grep -o '__[A-Z_]\+__' "$OUT" | sort -u >&2
  exit 1
fi

echo "wrote $OUT"
