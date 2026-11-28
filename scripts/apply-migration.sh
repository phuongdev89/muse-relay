#!/usr/bin/env bash
# Apply ONE SQL migration file to the Supabase project via the Management API
# (POST /v1/projects/{ref}/database/query). Idempotent migrations only — the
# endpoint does not track applied files like `supabase db push` does.
# Requires SUPABASE_ACCESS_TOKEN in .env (dashboard -> Account -> Access Tokens).
# Usage: bash scripts/apply-migration.sh supabase/migrations/<file>.sql
set -euo pipefail
cd "$(dirname "$0")/.."
# Strip CR in case .env was saved with CRLF line endings (WSL/Windows checkout).
set -a; . <(tr -d '\r' < ./.env); set +a
export SUPABASE_ACCESS_TOKEN="${SUPABASE_ACCESS_TOKEN:?missing SUPABASE_ACCESS_TOKEN in .env}"
FILE="${1:?usage: apply-migration.sh <path/to/migration.sql>}"
if [ ! -f "$FILE" ]; then
  echo "migration file not found: $FILE" >&2
  exit 1
fi
REF="${SUPABASE_URL#https://}"; REF="${REF%%.*}"
echo "Project ref: $REF"
echo "Applying: $FILE"

PAYLOAD="$(mktemp)"
RESPONSE="$(mktemp)"
trap 'rm -f "$PAYLOAD" "$RESPONSE"' EXIT

jq -Rs '{query: .}' "$FILE" > "$PAYLOAD"

HTTP=$(curl -sS -o "$RESPONSE" -w "%{http_code}" \
  -X POST "https://api.supabase.com/v1/projects/${REF}/database/query" \
  -H "Authorization: Bearer ${SUPABASE_ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  --data @"$PAYLOAD")
echo "HTTP ${HTTP}"
cat "$RESPONSE"
echo
if [ "$HTTP" != "200" ] && [ "$HTTP" != "201" ]; then
  echo "migration FAILED (HTTP ${HTTP})" >&2
  exit 1
fi
echo "migration applied OK"
