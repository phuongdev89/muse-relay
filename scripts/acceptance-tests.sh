#!/usr/bin/env bash
# Acceptance tests (step 5 of Muse's README) — run against the live project.
# Prints verdicts only; never prints tokens, emails, or JWTs.
set -uo pipefail
cd "$(dirname "$0")/.."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
set -a; . <(tr -d '\r' < ./.env); set +a
BASE="$SUPABASE_URL"
PASS=0; FAIL=0
ok(){ echo "PASS: $1"; PASS=$((PASS+1)); }
bad(){ echo "FAIL: $1"; FAIL=$((FAIL+1)); }
jqpy(){ python -I -c "$1"; }

echo "== T1: unauthenticated calls must get 401 =="
c=$(curl -s -m 20 -o "$TMP_DIR/at1a" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" -H 'content-type: application/json' -d '{"action":"image","params":{"prompt":"x"}}')
[ "$c" = "401" ] && ok "T1 submit_message no-auth -> 401" || bad "T1 submit_message got $c: $(head -c 120 "$TMP_DIR/at1a")"
c=$(curl -s -m 20 -o "$TMP_DIR/at1b" -w '%{http_code}' -X POST "$BASE/functions/v1/claim_message" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T1 claim_message no-token -> 401" || bad "T1 claim_message got $c: $(head -c 120 "$TMP_DIR/at1b")"
c=$(curl -s -m 20 -o "$TMP_DIR/at1c" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T1 submit_result no-token -> 401" || bad "T1 submit_result got $c: $(head -c 120 "$TMP_DIR/at1c")"

echo "== owner JWT via admin magic link (not printed) =="
EMAIL=$(curl -s -m 20 "$BASE/auth/v1/admin/users?id=$RELAY_OWNER_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
  | jqpy "import json,sys; d=json.load(sys.stdin); print((d.get('users') or [{}])[0].get('email',''))")
[ -n "$EMAIL" ] || { echo "FAIL: cannot resolve owner email"; exit 1; }
GEN=$(curl -s -m 20 -X POST "$BASE/auth/v1/admin/generate_link" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' \
  -d "{\"type\":\"magiclink\",\"email\":\"$EMAIL\"}")
TH=$(echo "$GEN" | jqpy "import json,sys,urllib.parse as u; d=json.load(sys.stdin); p=d.get('properties') or {};
th=d.get('token_hash') or p.get('token_hash') or d.get('hashed_token') or p.get('hashed_token') or '';
al=d.get('action_link') or p.get('action_link') or '';
print(th or (u.parse_qs(u.urlparse(al).query).get('token',[''])[0]))")
[ -n "$TH" ] || { echo "FAIL: no token in generate_link response: $(echo "$GEN" | head -c 200)"; exit 1; }
JWT=$(curl -s -m 20 -X POST "$BASE/auth/v1/verify" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"type\":\"magiclink\",\"token_hash\":\"$TH\"}" \
  | jqpy "import json,sys; print(json.load(sys.stdin).get('access_token',''))")
[ -n "$JWT" ] || { echo "FAIL: owner JWT not obtained (verify endpoint rejected token)"; exit 1; }
echo "owner JWT obtained"

echo "== T-L: no privileged muse (fail-closed, per owner ruling) =="
GTC=$(curl -s -m 20 -o "$TMP_DIR/atla" -w '%{http_code}' -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: 0000000000000000000000000000000000000000000000000000000000000000" -H 'content-type: application/json' -d '{}')
[ "$GTC" = "401" ] && ok "T-La unknown token -> 401 (nothing falls back)" || bad "T-La got $GTC: $(head -c 120 "$TMP_DIR/atla")"
c=$(curl -s -m 20 -o "$TMP_DIR/atlb" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"action":"chat","params":{"prompt":"[ACCEPTANCE] tl no recipient"}}')
[ "$c" = "400" ] && ok "T-Lb submit without recipient -> 400 (no default muse)" || bad "T-Lb got $c: $(head -c 120 "$TMP_DIR/atlb")"

echo "== T-MM: multi-muse registry + queue isolation =="
MM_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
MM_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export MM_TOKEN
MM_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['MM_TOKEN'].encode()).hexdigest())")
MM_ROOT="/acceptance-mm-muse/"
MMB="$TMP_DIR/acceptance-mm-muse.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance MM","token_hash":"%s","dropbox_root":"%s"}' \
  "$RELAY_OWNER_ID" "$MM_REC" "$MM_HASH" "$MM_ROOT" > "$MMB"
MMC=$(curl -s -m 20 -o "$TMP_DIR/atmma" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$MMB")
rm -f "$MMB"
[ "$MMC" = "201" ] && ok "T-MMa wizard-style registry insert (owner JWT) -> 201" || bad "T-MMa insert got $MMC: $(head -c 200 "$TMP_DIR/atmma")"
ANONC=$(curl -s -m 20 -o "$TMP_DIR/atmmz" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"owner_id":"00000000-0000-0000-0000-000000000000","recipient":"11111111-1111-4111-8111-111111111111","name":"x","token_hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dropbox_root":"/x/"}')
[ "$ANONC" != "201" ] && ok "T-MMb anonymous insert blocked by RLS ($ANONC)" || bad "T-MMb anon insert unexpectedly created a row"
ANONG=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=recipient" -H "apikey: $SUPABASE_PUBLISHABLE_KEY")
[ "$ANONG" = "[]" ] && ok "T-MMc anonymous read of registry -> [] (RLS)" || bad "T-MMc anon read leaked: $ANONG"

MMQ="$TMP_DIR/acceptance-mm-q.json"
printf '{"recipient":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] mm queue"}}' "$MM_REC" > "$MMQ"
MSUB=$(curl -s -m 20 -o "$TMP_DIR/atmmb" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$MMQ")
MSG_M1=$(cat "$TMP_DIR/atmmb" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
[ "$MSUB" = "201" ] && [ -n "$MSG_M1" ] && ok "T-MMd submit to registered muse -> 201" || bad "T-MMd got $MSUB: $(head -c 200 "$TMP_DIR/atmmb")"

ISO1=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $RELAY_TOKEN" -H 'content-type: application/json' -d '{}')
ISO1N=$(echo "$ISO1" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
[ "$ISO1N" = "True" ] && ok "T-MMe Nyx token does NOT see other muse's queue" || bad "T-MMe Nyx claimed foreign message: $(echo "$ISO1" | head -c 200)"
MCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $MM_TOKEN" -H 'content-type: application/json' -d '{}')
MC_ID=$(echo "$MCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
MC_CLAIM=$(echo "$MCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
MC_REC=$(echo "$MCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('recipient',''))")
[ "$MC_ID" = "$MSG_M1" ] && [ "$MC_REC" = "$MM_REC" ] && [ -n "$MC_CLAIM" ] && ok "T-MMf own token claims own message (recipient echoed)" || bad "T-MMf claim: $(echo "$MCLAIM" | head -c 200)"

MM_ROOTNEG=$(curl -s -m 20 -o "$TMP_DIR/atmmc" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $MM_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$MSG_M1\",\"claim_id\":\"$MC_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[\"/nolanthomas825cxoz@lappies.net/t-mm/steal.png\"],\"notes\":null,\"text\":\"x\"},\"error\":null}")
[ "$MM_ROOTNEG" = "400" ] && ok "T-MMg foreign dropbox root rejected -> 400" || bad "T-MMg got $MM_ROOTNEG: $(head -c 200 "$TMP_DIR/atmmc")"
MM_OWN=$(curl -s -m 20 -o "$TMP_DIR/atmmd" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $RELAY_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$MSG_M1\",\"claim_id\":\"$MC_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null,\"text\":\"x\"},\"error\":null}")
[ "$MM_OWN" = "403" ] && ok "T-MMh Nyx token cannot submit result for other muse -> 403" || bad "T-MMh got $MM_OWN: $(head -c 200 "$TMP_DIR/atmmd")"
MM_ERRBODY="$TMP_DIR/acceptance-mm-err.json"
printf '{"message_id":"%s","claim_id":"%s","status":"failed","output":{"dropbox_paths":[],"notes":null,"text":null},"error_code":"out_of_scope"}' "$MSG_M1" "$MC_CLAIM" > "$MM_ERRBODY"
MM_ERR=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $MM_TOKEN" -H 'content-type: application/json' -d @"$MM_ERRBODY")
rm -f "$MM_ERRBODY"
MM_ERR_OK=$(echo "$MM_ERR" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
MM_ERR_DB=$(curl -s -m 20 "$BASE/rest/v1/relay_results?select=error&message_id=eq.$MSG_M1" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
echo "$MM_ERR_DB" | grep -q 'out_of_scope' && [ "$MM_ERR_OK" = "True" ] && ok "T-MMi error_code-only failed result accepted (out_of_scope)" || bad "T-MMi res=$MM_ERR db=$MM_ERR_DB"

MMQ2="$TMP_DIR/acceptance-mm-q2.json"
printf '{"recipient":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] mm nyx-queue"}}' "$RELAY_RECIPIENT_ID" > "$MMQ2"
MSUB2=$(curl -s -m 20 -o "$TMP_DIR/atmme" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$MMQ2")
MSG_M2=$(cat "$TMP_DIR/atmme" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
rm -f "$MMQ2"
[ "$MSUB2" = "201" ] && [ -n "$MSG_M2" ] && ok "T-MMj submit to Nyx queue -> 201" || bad "T-MMj got $MSUB2"
ISO2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $MM_TOKEN" -H 'content-type: application/json' -d '{}')
ISO2N=$(echo "$ISO2" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
# No row-state assertion here: the LIVE Nyx daemon may legitimately claim this
# Nyx-addressed row moments later, which is correct behavior, not a leak. The
# isolation guarantee is fully proven by the claim returning message:null.
[ "$ISO2N" = "True" ] && ok "T-MMk other muse's token cannot claim Nyx's message" || bad "T-MMk claimed foreign row: $(echo "$ISO2" | head -c 200)"
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_M2" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=eq.$MM_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-MM =="

echo "== T-HB: claim heartbeat (relay_muses.last_claim_at) =="
HB_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
HB_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export HB_TOKEN
HB_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['HB_TOKEN'].encode()).hexdigest())")
HBB="$TMP_DIR/acceptance-hb-muse.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance HB","token_hash":"%s","dropbox_root":"/acceptance-hb/"}' \
  "$RELAY_OWNER_ID" "$HB_REC" "$HB_HASH" > "$HBB"
HBC=$(curl -s -m 20 -o "$TMP_DIR/athba" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$HBB")
rm -f "$HBB"
[ "$HBC" = "201" ] && ok "T-HBa heartbeat muse seeded -> 201" || bad "T-HBa seed got $HBC: $(head -c 200 "$TMP_DIR/athba")"

# An idle poll must stamp too: claiming against an empty queue is itself the
# liveness proof (10s hook poll, 10-minute watchdog claim per instruction).
HBCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $HB_TOKEN" -H 'content-type: application/json' -d '{}')
HBN=$(echo "$HBCLAIM" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
LC=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=last_claim_at&recipient=eq.$HB_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
LC_AGE=$(echo "$LC" | jqpy "import json,sys,datetime; rows=json.load(sys.stdin); v=(rows[0] or {}).get('last_claim_at') if rows else None; print('NULL' if not v else int((datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(v.replace('Z','+00:00'))).total_seconds()))")
echo "$HBN" | grep -q "True" && [ "$LC_AGE" != "NULL" ] && [ "$LC_AGE" -lt 120 ] 2>/dev/null \
  && ok "T-HBb empty-queue claim stamps fresh last_claim_at (${LC_AGE}s old)" \
  || bad "T-HBb claim=$(echo "$HBCLAIM" | head -c 120) last_claim_at=$LC age=$LC_AGE"

# A failed authentication must never move the heartbeat (401 exits before any write).
LC1=$(echo "$LC" | jqpy "import json,sys; print((json.load(sys.stdin)[0] or {}).get('last_claim_at',''))")
curl -s -m 20 -o "$TMP_DIR/athbb" -w '%{http_code}' -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" -H 'content-type: application/json' -d '{}' > "$TMP_DIR/athbc"
LC2=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=last_claim_at&recipient=eq.$HB_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print((json.load(sys.stdin)[0] or {}).get('last_claim_at',''))")
HB401=$(cat "$TMP_DIR/athbc")
[ "$HB401" = "401" ] && [ -n "$LC1" ] && [ "$LC2" = "$LC1" ] \
  && ok "T-HBc unknown token -> 401, last_claim_at untouched" \
  || bad "T-HBc code=$HB401 before=$LC1 after=$LC2"

curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=eq.$HB_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-HB =="

echo "== T-G: group chat (v8 mention routing) =="
GA_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
GB_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
GC_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
GD_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
GA_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
GB_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
GC_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
GD_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export GA_TOKEN GB_TOKEN GC_TOKEN GD_TOKEN
GA_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['GA_TOKEN'].encode()).hexdigest())")
GB_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['GB_TOKEN'].encode()).hexdigest())")
GC_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['GC_TOKEN'].encode()).hexdigest())")
GD_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['GD_TOKEN'].encode()).hexdigest())")
MMB="$TMP_DIR/acceptance-tg-muses.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance GA","token_hash":"%s","dropbox_root":"/acceptance-ga/"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance GB","token_hash":"%s","dropbox_root":"/acceptance-gb/"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance GC","token_hash":"%s","dropbox_root":"/acceptance-gc/"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance GD","token_hash":"%s","dropbox_root":"/acceptance-gd/"}\n' \
  "$RELAY_OWNER_ID" "$GA_REC" "$GA_HASH" "$RELAY_OWNER_ID" "$GB_REC" "$GB_HASH" "$RELAY_OWNER_ID" "$GC_REC" "$GC_HASH" "$RELAY_OWNER_ID" "$GD_REC" "$GD_HASH" > "$MMB"
ND_ROWS=0
while IFS= read -r line; do
  printf '%s' "$line" > "$MMB.one"
  rc=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$MMB.one")
  [ "$rc" = "201" ] && ND_ROWS=$((ND_ROWS+1))
done < "$MMB"
rm -f "$MMB" "$MMB.one"
[ "$ND_ROWS" = "4" ] && ok "T-Ga 4 test muses seeded -> 201 x4" || bad "T-Ga seeded only $ND_ROWS/4"

ANONG=$(curl -s -m 20 -o "$TMP_DIR/atgg" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_groups" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"owner_id":"00000000-0000-0000-0000-000000000000","name":"anon group"}')
[ "$ANONG" != "201" ] && ok "T-Gb anonymous group insert blocked by RLS ($ANONG)" || bad "T-Gb anon group insert unexpectedly created a row"

GGB="$TMP_DIR/acceptance-tg-group.json"
G_ID=$(python -I -c "import uuid; print(uuid.uuid4())")
printf '{"id":"%s","owner_id":"%s","name":"Acceptance Group"}' "$G_ID" "$RELAY_OWNER_ID" > "$GGB"
rc=$(curl -s -m 20 -o "$TMP_DIR/atgg2" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$GGB")
[ "$rc" = "201" ] && ok "T-Gc owner creates group -> 201" || bad "T-Gc got $rc: $(head -c 200 "$TMP_DIR/atgg2")"
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance GA"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance GB"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance GC"}\n' \
  "$G_ID" "$GA_REC" "$G_ID" "$GB_REC" "$G_ID" "$GC_REC" > "$GGB"
ND_ROWS=0
while IFS= read -r line; do
  printf '%s' "$line" > "$GGB.one"
  rc=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_group_members" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$GGB.one")
  [ "$rc" = "201" ] && ND_ROWS=$((ND_ROWS+1))
done < "$GGB"
rm -f "$GGB" "$GGB.one"
[ "$ND_ROWS" = "3" ] && ok "T-Gd 3 members joined -> 201 x3" || bad "T-Gd joined only $ND_ROWS/3"

# Owner post WITHOUT any mention: still recorded in the timeline (one done row
# addressed to the owner itself) but NO muse is woken.
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg hello group"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
G_IDS=$(cat "$TMP_DIR/atgq" | jqpy "import json,sys; print(' '.join(json.load(sys.stdin).get('message_ids',[])))")
set -- $G_IDS
GM_O=${1:-}
GE_OK="False"
if [ -n "$GM_O" ]; then
  GEROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=status,recipient,params&id=eq.$GM_O" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
  GE_OK=$(echo "$GEROW" | jqpy "import json,sys; rows=json.load(sys.stdin); p=(rows[0]['params'] if rows else {}); print(len(rows)==1 and rows[0]['status']=='done' and rows[0]['recipient']=='$RELAY_OWNER_ID' and p.get('thread_id')=='$G_ID' and p.get('prompt','').startswith('[Owner]: '))")
fi
[ "$GSUB" = "201" ] && [ "$GE_OK" = "True" ] && ok "T-Ge owner post no mention -> 1 record-only done row (owner recipient, thread_id stamped)" || bad "T-Ge got $GSUB ids=[$G_IDS] row=$GEROW"

GISO=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GD_TOKEN" -H 'content-type: application/json' -d '{}')
GISON=$(echo "$GISO" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
[ "$GISON" = "True" ] && ok "T-Gf muse OUTSIDE group cannot claim group rows" || bad "T-Gf outsider claimed: $(echo "$GISO" | head -c 200)"

# Owner post WITH @Acceptance GA: exactly one delivery row, mention inline.
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @Acceptance GA start"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
G_IDS=$(cat "$TMP_DIR/atgq" | jqpy "import json,sys; print(' '.join(json.load(sys.stdin).get('message_ids',[])))")
set -- $G_IDS
GM_A=${1:-}
GCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d '{}')
GA_ID=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GA_CLAIM=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GA_PARAMS=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); import json as j; print(j.dumps(m.get('params') or {}))")
GA_PROMPT=$(echo "$GA_PARAMS" | jqpy "import json,sys; print(json.load(sys.stdin).get('prompt',''))")
GA_THREAD=$(echo "$GA_PARAMS" | jqpy "import json,sys; print(json.load(sys.stdin).get('thread_id',''))")
[ "$GSUB" = "201" ] && [ -n "$GM_A" ] && [ "${2:-}" = "" ] && [ "$GA_ID" = "$GM_A" ] && echo "$GA_PROMPT" | grep -q '^\[Owner\]: \[ACCEPTANCE\] tg @Acceptance GA start$' && [ "$GA_THREAD" = "$G_ID" ] \
  && ok "T-Gg owner @Name post -> single GA row, [Owner] prefix, thread_id=group" || bad "T-Gg got $GSUB ids=[$G_IDS] id=$GA_ID prompt=[$GA_PROMPT] thread=[$GA_THREAD]"

# THE LOOP FIX: a reply with NO mention fans out to NOBODY.
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GA reply no mention"},"error":null}' "$GA_ID" "$GA_CLAIM" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
MP_N=$(curl -s -m 20 "$BASE/rest/v1/relay_group_posts?select=message_id&group_id=eq.$G_ID&from_kind=eq.muse" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GB_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GB_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GC_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GC_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$MP_N" = "0" ] && [ "$GB_N" = "0" ] && [ "$GC_N" = "0" ] && ok "T-Gh GA reply without mention -> NO fan-out (greeting loop killed)" || bad "T-Gh res=$GRES posts=$MP_N gb=$GB_N gc=$GC_N"

# A reply that MENTIONS @Acceptance GB reaches exactly GB (thread_id stamped).
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @Acceptance GA route"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
GCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d '{}')
GA_ID=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GA_CLAIM=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GA passes to @Acceptance GB"},"error":null}' "$GA_ID" "$GA_CLAIM" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
GBROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id,recipient,status,params&recipient=eq.$GB_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
GB_OK=$(echo "$GBROW" | jqpy "import json,sys; rows=json.load(sys.stdin); p=(rows[0]['params'] if rows else {}); print(len(rows)==1 and rows[0]['recipient']=='$GB_REC' and p.get('prompt')=='[Acceptance GA]: GA passes to @Acceptance GB' and p.get('thread_id')=='$G_ID')")
TURN_POST=$(curl -s -m 20 "$BASE/rest/v1/relay_group_posts?select=message_id,turn&group_id=eq.$G_ID&from_kind=eq.muse" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
TURN_OK=$(echo "$TURN_POST" | jqpy "import json,sys; rows=json.load(sys.stdin); print(len(rows)==1 and rows[0]['turn']==2)")
[ "$GOK" = "True" ] && [ "$GB_OK" = "True" ] && [ "$TURN_OK" = "True" ] && ok "T-Gi GA reply @GB -> exactly 1 GB row (turn 2, thread_id stamped)" || bad "T-Gi res=$GRES rows=$GBROW posts=$TURN_POST"

GB_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GB_TOKEN" -H 'content-type: application/json' -d '{}')
GB_ID=$(echo "$GB_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GB_CLAIMID=$(echo "$GB_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GB hands to @Acceptance GC"},"error":null}' "$GB_ID" "$GB_CLAIMID" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GB_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
GCROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GC_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
GC_N=$(echo "$GCROW" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$GC_N" = "1" ] && ok "T-Gj GB reply @GC -> exactly 1 GC row (turn 3)" || bad "T-Gj res=$GRES gcrows=$GCROW"

# Force the cap: bump GC's post row to turn=12, then a reply WITH a mention
# must still NOT fan out.
GC_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GC_TOKEN" -H 'content-type: application/json' -d '{}')
GC_ID=$(echo "$GC_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GC_CLAIMID=$(echo "$GC_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
curl -s -m 20 -X PATCH "$BASE/rest/v1/relay_group_posts?message_id=eq.$GC_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d '{"turn":12}' > /dev/null
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GC reply at cap @Acceptance GA"},"error":null}' "$GC_ID" "$GC_CLAIMID" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GC_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
GAPEND=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GA_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
GAP_N=$(echo "$GAPEND" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$GAP_N" = "0" ] && ok "T-Gk turn cap: mention reply at turn 12 -> ok, no fan-out" || bad "T-Gk res=$GRES gapend=$GAPEND"

# v9 owner ruling: @all is OWNER-ONLY. GA's reply containing @all must wake
# NOBODY (silently ignored like an unknown mention) and the chain stops.
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @Acceptance GA all"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
GCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d '{}')
GA_ID=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GA_CLAIM=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GA calls @all now"},"error":null}' "$GA_ID" "$GA_CLAIM" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
GB_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GB_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GC_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GC_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GAP_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GA_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$GB_N" = "0" ] && [ "$GC_N" = "0" ] && [ "$GAP_N" = "0" ] && ok "T-GNa muse reply @all -> NO fan-out (owner-only command)" || bad "T-GNa res=$GRES gb=$GB_N gc=$GC_N ga=$GAP_N"

# A muse steers the chain with at most ONE named agent: a reply tagging
# several agents fans out to NOBODY (task decomposition happens across turns,
# never via mass pinging in one output).
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @Acceptance GA multi"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
GCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d '{}')
GA_ID=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GA_CLAIM=$(echo "$GCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GA tags @Acceptance GB and @Acceptance GC together"},"error":null}' "$GA_ID" "$GA_CLAIM" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GA_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
GB_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GB_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GC_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GC_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$GB_N" = "0" ] && [ "$GC_N" = "0" ] && ok "T-GNc muse reply tagging 2 agents -> NO fan-out (single-mention rule)" || bad "T-GNc res=$GRES gb=$GB_N gc=$GC_N"

# Unknown mention: silently ignored, nothing fans out. The owner @GB post
# gives GB a row to claim (muse @all no longer fans one out).
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @Acceptance GB probe"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
GB_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $GB_TOKEN" -H 'content-type: application/json' -d '{}')
GB_ID=$(echo "$GB_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
GB_CLAIMID=$(echo "$GB_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
GREP="$TMP_DIR/acceptance-tg-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"GB unknown @Nobody here"},"error":null}' "$GB_ID" "$GB_CLAIMID" > "$GREP"
GRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $GB_TOKEN" -H 'content-type: application/json' -d @"$GREP")
rm -f "$GREP"
GOK=$(echo "$GRES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
UNKNOWN=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&params->>prompt=like.%5BAcceptance%20GB%5D%3A%20GB%20unknown*" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
UNKNOWN_N=$(echo "$UNKNOWN" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GOK" = "True" ] && [ "$UNKNOWN_N" = "0" ] && ok "T-GNb unknown mention @Nobody -> ignored, no fan-out" || bad "T-GNb res=$GRES unknown=$UNKNOWN"

# Owner @all post: one delivery row per member (3).
GQ="$TMP_DIR/acceptance-tg-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] tg @all assemble"}}' "$G_ID" > "$GQ"
GSUB=$(curl -s -m 20 -o "$TMP_DIR/atgq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$GQ")
rm -f "$GQ"
G_IDS=$(cat "$TMP_DIR/atgq" | jqpy "import json,sys; print(' '.join(json.load(sys.stdin).get('message_ids',[])))")
G_IDS_N=$(echo "$G_IDS" | wc -w | tr -d ' ')
GA_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GA_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
GB_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$GB_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$GSUB" = "201" ] && [ "$G_IDS_N" = "3" ] && [ "$GA_N" = "1" ] && [ "$GB_N" = "1" ] && ok "T-Gl owner @all post -> 3 delivery rows (GA/GB/GC)" || bad "T-Gl got $GSUB ids_n=$G_IDS_N ga=$GA_N gb=$GB_N"

GNEG=$(curl -s -m 20 -o "$TMP_DIR/atgn" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"group_id\":\"$G_ID\",\"action\":\"image\",\"params\":{\"prompt\":\"[ACCEPTANCE] tg neg\"}}")
[ "$GNEG" = "400" ] && ok "T-Gm group + action image -> 400" || bad "T-Gm got $GNEG: $(head -c 200 "$TMP_DIR/atgn")"
GNEG2=$(curl -s -m 20 -o "$TMP_DIR/atgn2" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d '{"group_id":"00000000-0000-0000-0000-000000000000","action":"chat","params":{"prompt":"[ACCEPTANCE] tg neg2"}}')
[ "$GNEG2" = "404" ] && ok "T-Gn foreign group_id -> 404 group_not_found" || bad "T-Gn got $GNEG2: $(head -c 200 "$TMP_DIR/atgn2")"

echo "== cleanup T-G rows =="
# Everything addressed to the test muses goes at once (covers owner rows,
# fan-out rows and abandoned claims), the record-only owner rows of THIS
# acceptance group go by thread_id, then the group cascades members, and
# finally the muse registry rows themselves.
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=in.($GA_REC,$GB_REC,$GC_REC,$GD_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$RELAY_OWNER_ID&params->>thread_id=eq.$G_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_groups?id=eq.$G_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=in.($GA_REC,$GB_REC,$GC_REC,$GD_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-G =="

echo "== T-SP/T-BF: v9 group rules + unread backfill =="
SP_A_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
SP_B_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
SP_A_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
SP_B_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export SP_A_TOKEN SP_B_TOKEN
SP_A_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['SP_A_TOKEN'].encode()).hexdigest())")
SP_B_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['SP_B_TOKEN'].encode()).hexdigest())")
SPM="$TMP_DIR/acceptance-sp-muses.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance SA","token_hash":"%s","dropbox_root":"/acceptance-sa/"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance SB","token_hash":"%s","dropbox_root":"/acceptance-sb/"}\n' \
  "$RELAY_OWNER_ID" "$SP_A_REC" "$SP_A_HASH" "$RELAY_OWNER_ID" "$SP_B_REC" "$SP_B_HASH" > "$SPM"
ND_ROWS=0
while IFS= read -r line; do
  printf '%s' "$line" > "$SPM.one"
  rc=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$SPM.one")
  [ "$rc" = "201" ] && ND_ROWS=$((ND_ROWS+1))
done < "$SPM"
rm -f "$SPM" "$SPM.one"
[ "$ND_ROWS" = "2" ] && ok "T-SP0 2 rules-test muses seeded -> 201 x2" || bad "T-SP0 seeded only $ND_ROWS/2"

SPG="$TMP_DIR/acceptance-sp-group.json"
G2_ID=$(python -I -c "import uuid; print(uuid.uuid4())")
printf '{"id":"%s","owner_id":"%s","name":"Acceptance Rules Group"}' "$G2_ID" "$RELAY_OWNER_ID" > "$SPG"
rc=$(curl -s -m 20 -o "$TMP_DIR/atspg" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$SPG")
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance SA"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance SB"}\n' \
  "$G2_ID" "$SP_A_REC" "$G2_ID" "$SP_B_REC" > "$SPG"
ND_ROWS=0
while IFS= read -r line; do
  printf '%s' "$line" > "$SPG.one"
  rc2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_group_members" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$SPG.one")
  [ "$rc2" = "201" ] && ND_ROWS=$((ND_ROWS+1))
done < "$SPG"
rm -f "$SPG" "$SPG.one"
[ "$rc" = "201" ] && [ "$ND_ROWS" = "2" ] && ok "T-SP1 rules group + 2 members created" || bad "T-SP1 group=$rc members=$ND_ROWS"

# T-SPa: the group's FIRST send (record-only, no mention) generates + stores
# the regulation text on relay_groups.rules. ASCII anchors only (roster names,
# output.text, @all) because the rules text itself is Vietnamese UTF-8.
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] sp m1 hello"}}' "$G2_ID" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
SP_RULES=$(curl -s -m 20 "$BASE/rest/v1/relay_groups?select=rules&id=eq.$G2_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
SP_RULES_OK=$(echo "$SP_RULES" | jqpy "import json,sys; rows=json.load(sys.stdin); r=(rows[0].get('rules') or '') if rows else ''; print(len(rows)==1 and len(r)>200 and 'Acceptance Rules Group' in r and '@Acceptance SA' in r and '@Acceptance SB' in r and 'output.text' in r and '@all' in r and 'agent' in r)")
[ "$SPSUB" = "201" ] && [ "$SP_RULES_OK" = "True" ] && ok "T-SPa first group send stores rules (name + roster + agent wording)" || bad "T-SPa got $SPSUB rules=$SP_RULES"

# m2: owner @SA -> SA's first claim carries system_prompt + m1 in history,
# while the legacy `message` shape stays intact.
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] sp m2 @Acceptance SA start"}}' "$G2_ID" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
set -- $(cat "$TMP_DIR/atspq" | jqpy "import json,sys; print(' '.join(json.load(sys.stdin).get('message_ids',[])))")
SP_M2=${1:-}
SPCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_A_TOKEN" -H 'content-type: application/json' -d '{}')
SP_A_ID=$(echo "$SPCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
SP_A_CLAIM=$(echo "$SPCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
SP_A_SP=$(echo "$SPCLAIM" | jqpy "import json,sys; g=json.load(sys.stdin).get('group') or {}; print(g.get('system_prompt') or '')")
SP_A_SHAPE=$(echo "$SPCLAIM" | jqpy "import json,sys; d=json.load(sys.stdin); m=(d.get('message') or {}); p=(m.get('params') or {}); print(m.get('id','')!='' and m.get('claim_id','')!='' and m.get('action')=='chat' and p.get('thread_id')=='$G2_ID' and isinstance(d.get('group'),dict))")
[ "$SPSUB" = "201" ] && [ "$SP_A_ID" = "$SP_M2" ] && [ "$SP_A_SHAPE" = "True" ] && ok "T-SPb first claim: message shape intact + group key present" || bad "T-SPb got $SPSUB id=$SP_A_ID shape=$SP_A_SHAPE"
SP_A_HIST=$(echo "$SPCLAIM" | jqpy "import json,sys; h=(json.load(sys.stdin).get('group') or {}).get('history') or []; print(';'.join(i['kind']+':'+i['text'] for i in h))")
echo "$SP_A_SP" | grep -q 'Acceptance Rules Group' && [ "$SP_A_HIST" = "owner:[ACCEPTANCE] sp m1 hello" ] && ok "T-SPc first claim history = prior record-only utterance, oldest first" || bad "T-SPc sp=[$SP_A_SP] hist=[$SP_A_HIST]"

# SA replies r1 (no mention -> owner-only), then owner @SB: SB's first claim
# must see m1 + r1 + m2 in order.
SPREP="$TMP_DIR/acceptance-sp-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"SA reply r1 no mention"},"error":null}' "$SP_A_ID" "$SP_A_CLAIM" > "$SPREP"
SPRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $SP_A_TOKEN" -H 'content-type: application/json' -d @"$SPREP")
rm -f "$SPREP"
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] sp m3 @Acceptance SB join"}}' "$G2_ID" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
SP_B_M3=$(cat "$TMP_DIR/atspq" | jqpy "import json,sys; ids=json.load(sys.stdin).get('message_ids',[]); print(ids[0] if ids else '')")
SPBCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_B_TOKEN" -H 'content-type: application/json' -d '{}')
SP_B_ID=$(echo "$SPBCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
SP_B_CLAIM=$(echo "$SPBCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
SP_B_SP=$(echo "$SPBCLAIM" | jqpy "import json,sys; g=json.load(sys.stdin).get('group') or {}; print(bool(g.get('system_prompt')))")
SP_B_HIST=$(echo "$SPBCLAIM" | jqpy "import json,sys; h=(json.load(sys.stdin).get('group') or {}).get('history') or []; print(';'.join(i['kind'] for i in h))")
# Chronological order: m1 (owner), m2 (owner @SA), r1 (SA's reply — result time
# lands after m2's post), so the kinds are owner,owner,muse.
[ "$SPSUB" = "201" ] && [ "$SP_B_ID" = "$SP_B_M3" ] && [ "$SP_B_SP" = "True" ] && [ "$SP_B_HIST" = "owner;owner;muse" ] && ok "T-SPd late muse first claim: rules + full history (m1,m2,r1)" || bad "T-SPd got $SPSUB id=$SP_B_ID sp=$SP_B_SP hist=[$SP_B_HIST]"

# SB replies r2 @SA -> SA's delivery row; SA's SECOND claim: no system_prompt
# again, and the current muse reply is NOT duplicated into history (only the
# owner utterance SA missed comes back).
SPREP="$TMP_DIR/acceptance-sp-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"SB passes back to @Acceptance SA"},"error":null}' "$SP_B_ID" "$SP_B_CLAIM" > "$SPREP"
SPRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $SP_B_TOKEN" -H 'content-type: application/json' -d @"$SPREP")
rm -f "$SPREP"
SP_M4=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&recipient=eq.$SP_A_REC&status=eq.pending" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; rows=json.load(sys.stdin); print(rows[0]['id'] if rows else '')")
SPCLAIM2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_A_TOKEN" -H 'content-type: application/json' -d '{}')
SP_A2_ID=$(echo "$SPCLAIM2" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
SP_A2_CLAIM=$(echo "$SPCLAIM2" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
SP_A2_SP=$(echo "$SPCLAIM2" | jqpy "import json,sys; d=json.load(sys.stdin); g=d.get('group') or {}; print(g.get('system_prompt') is None)")
SP_A2_HIST=$(echo "$SPCLAIM2" | jqpy "import json,sys; h=(json.load(sys.stdin).get('group') or {}).get('history') or []; print(';'.join(i['kind']+':'+i['text'] for i in h))")
[ "$SP_A2_ID" = "$SP_M4" ] && [ "$SP_A2_SP" = "True" ] && [ "$SP_A2_HIST" = "owner:[ACCEPTANCE] sp m3 @Acceptance SB join" ] && ok "T-BFa returning claim: no rules re-send, current reply deduped, missed owner utterance delivered" || bad "T-BFa id=$SP_A2_ID/$SP_M4 sp_null=$SP_A2_SP hist=[$SP_A2_HIST]"

# SA speaks alone (no mention), owner speaks to SA again, then owner @SB:
# SB's next claim backfills BOTH the muse reply it never received AND the
# owner utterance addressed to SA.
SPREP="$TMP_DIR/acceptance-sp-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":[],"notes":null,"text":"SA thinks alone r3"},"error":null}' "$SP_A2_ID" "$SP_A2_CLAIM" > "$SPREP"
SPRES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $SP_A_TOKEN" -H 'content-type: application/json' -d @"$SPREP")
rm -f "$SPREP"
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] sp m5 @Acceptance SA again"}}' "$G2_ID" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_A_TOKEN" -H 'content-type: application/json' -d '{}' > /dev/null
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] sp m6 @Acceptance SB wrap"}}' "$G2_ID" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
SP_B_M6=$(cat "$TMP_DIR/atspq" | jqpy "import json,sys; ids=json.load(sys.stdin).get('message_ids',[]); print(ids[0] if ids else '')")
SPBCLAIM2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_B_TOKEN" -H 'content-type: application/json' -d '{}')
SP_B2_ID=$(echo "$SPBCLAIM2" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
SP_B2_SP=$(echo "$SPBCLAIM2" | jqpy "import json,sys; d=json.load(sys.stdin); g=d.get('group') or {}; print(g.get('system_prompt') is None)")
SP_B2_HIST=$(echo "$SPBCLAIM2" | jqpy "import json,sys; h=(json.load(sys.stdin).get('group') or {}).get('history') or []; print(';'.join(i['kind']+':'+i['text'] for i in h))")
[ "$SP_B2_ID" = "$SP_B_M6" ] && [ "$SP_B2_SP" = "True" ] && [ "$SP_B2_HIST" = "muse:SA thinks alone r3;owner:[ACCEPTANCE] sp m5 @Acceptance SA again" ] && ok "T-BFb backfill covers missed muse reply + missed owner utterance, ordered" || bad "T-BFb id=$SP_B2_ID/$SP_B_M6 sp_null=$SP_B2_SP hist=[$SP_B2_HIST]"

SPCUR=$(curl -s -m 20 "$BASE/rest/v1/relay_group_members?select=last_seen_at&group_id=eq.$G2_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
SPCUR_N=$(echo "$SPCUR" | jqpy "import json,sys; rows=json.load(sys.stdin); print(len(rows)==2 and all(r.get('last_seen_at') for r in rows))")
[ "$SPCUR_N" = "True" ] && ok "T-BFc per-member delivery cursor stamped (last_seen_at set x2)" || bad "T-BFc cursors=$SPCUR"

# Direct-path regression: a non-group claim must NOT carry the group key.
SPQ="$TMP_DIR/acceptance-sp-q.json"
printf '{"recipient":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] bf direct"}}' "$SP_B_REC" > "$SPQ"
SPSUB=$(curl -s -m 20 -o "$TMP_DIR/atspq" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$SPQ")
rm -f "$SPQ"
SPDCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $SP_B_TOKEN" -H 'content-type: application/json' -d '{}')
SP_D_OK=$(echo "$SPDCLAIM" | jqpy "import json,sys; d=json.load(sys.stdin); print((d.get('message') or {}).get('id','')!='' and 'group' not in d)")
[ "$SPSUB" = "201" ] && [ "$SP_D_OK" = "True" ] && ok "T-BFd direct chat claim has NO group key (legacy shape)" || bad "T-BFd got $SPSUB resp=$(echo "$SPDCLAIM" | head -c 200)"

echo "== cleanup T-SP/T-BF rows =="
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=in.($SP_A_REC,$SP_B_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$RELAY_OWNER_ID&params->>thread_id=eq.$G2_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_groups?id=eq.$G2_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=in.($SP_A_REC,$SP_B_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-SP/T-BF =="

echo "== T-HO: Muse->Muse Dropbox copy bridge (variant A) =="
HO_TS=$(python -I -c "import time; print(int(time.time()))")
HO_SRC_ROOT="/acceptance-ho-${HO_TS}/"
HO_SRC_FILE="${HO_SRC_ROOT}handoff-test.txt"
HO_DST_ROOT="/a@n.com/"
DBX_TOK=$(python -I - <<'PYEOF'
import json, os, urllib.parse, urllib.request
form = urllib.parse.urlencode({
    "grant_type": "refresh_token",
    "refresh_token": os.environ["DROPBOX_REFRESH_TOKEN"],
    "client_id": os.environ["DROPBOX_APP_KEY"],
    "client_secret": os.environ["DROPBOX_APP_SECRET"],
}).encode("utf-8")
r = urllib.request.Request("https://api.dropboxapi.com/oauth2/token", data=form, headers={"Content-Type": "application/x-www-form-urlencoded"}, method="POST")
with urllib.request.urlopen(r, timeout=20) as resp:
    print(json.loads(resp.read().decode("utf-8")).get("access_token", ""))
PYEOF
)
HO_UP_CODE=$(curl -s -m 20 -o "$TMP_DIR/athoup" -w '%{http_code}' -X POST "https://content.dropboxapi.com/2/files/upload" \
  -H "Authorization: Bearer $DBX_TOK" \
  -H "Content-Type: application/octet-stream" \
  -H "Dropbox-API-Arg: {\"path\":\"$HO_SRC_FILE\",\"mode\":\"overwrite\",\"autorename\":false,\"mute\":true}" \
  --data-binary "acceptance handoff $HO_TS")

HO_A_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
HO_B_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
HO_C_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
HO_A_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
HO_B_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
HO_C_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export HO_A_TOKEN HO_B_TOKEN HO_C_TOKEN
HO_A_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['HO_A_TOKEN'].encode()).hexdigest())")
HO_B_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['HO_B_TOKEN'].encode()).hexdigest())")
HO_C_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['HO_C_TOKEN'].encode()).hexdigest())")

HOM="$TMP_DIR/acceptance-ho-muses.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance HOA","token_hash":"%s","dropbox_root":"%s"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance HOB","token_hash":"%s","dropbox_root":"%s"}\n' \
  "$RELAY_OWNER_ID" "$HO_A_REC" "$HO_A_HASH" "$HO_SRC_ROOT" "$RELAY_OWNER_ID" "$HO_B_REC" "$HO_B_HASH" "$HO_DST_ROOT" > "$HOM"
HO_SEED=0
while IFS= read -r line; do
  printf '%s' "$line" > "$HOM.one"
  rc=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$HOM.one")
  [ "$rc" = "201" ] && HO_SEED=$((HO_SEED+1))
done < "$HOM"
rm -f "$HOM" "$HOM.one"

HO_GID=$(python -I -c "import uuid; print(uuid.uuid4())")
HOG="$TMP_DIR/acceptance-ho-group.json"
printf '{"id":"%s","owner_id":"%s","name":"Acceptance HO Group"}' "$HO_GID" "$RELAY_OWNER_ID" > "$HOG"
HO_GC=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$HOG")
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance HOA"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance HOB"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance HOC"}\n' \
  "$HO_GID" "$HO_A_REC" "$HO_GID" "$HO_B_REC" "$HO_GID" "$HO_C_REC" > "$HOG"
HO_MEM=0
while IFS= read -r line; do
  printf '%s' "$line" > "$HOG.one"
  rc2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_group_members" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$HOG.one")
  [ "$rc2" = "201" ] && HO_MEM=$((HO_MEM+1))
done < "$HOG"
rm -f "$HOG" "$HOG.one"

HOQ="$TMP_DIR/acceptance-ho-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] ho1 @Acceptance HOA pass asset"}}' "$HO_GID" > "$HOQ"
HOSUB1=$(curl -s -m 20 -o "$TMP_DIR/athosub1" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$HOQ")
rm -f "$HOQ"
HO_ACLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $HO_A_TOKEN" -H 'content-type: application/json' -d '{}')
HO_A_ID=$(echo "$HO_ACLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
HO_A_CID=$(echo "$HO_ACLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
HO_REP="$TMP_DIR/acceptance-ho-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":["%s"],"notes":null,"text":"HOA hands off to @Acceptance HOB"},"error":null}' "$HO_A_ID" "$HO_A_CID" "$HO_SRC_FILE" > "$HO_REP"
HO_SR1=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $HO_A_TOKEN" -H 'content-type: application/json' -d @"$HO_REP")
rm -f "$HO_REP"
HO_SR1_OK=$(echo "$HO_SR1" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")

HO_BCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $HO_B_TOKEN" -H 'content-type: application/json' -d '{}')
HO_COPIED_PATH=$(echo "$HO_BCLAIM" | jqpy "import json,sys; p=((json.load(sys.stdin).get('message') or {}).get('params') or {}); refs=p.get('reference_dropbox_paths') or []; print(refs[0] if len(refs)==1 else '')")
HO_B_OK=$(echo "$HO_BCLAIM" | jqpy "import json,sys; d=json.load(sys.stdin); m=(d.get('message') or {}); p=(m.get('params') or {}); refs=p.get('reference_dropbox_paths'); print(isinstance(refs,list) and len(refs)==1 and refs[0].startswith('${HO_DST_ROOT}${HO_GID}/') and p.get('prompt')=='[Acceptance HOA]: HOA hands off to @Acceptance HOB' and 'reference_dropbox_paths' in ((d.get('group') or {}).get('system_prompt') or ''))")
HO_MD_CODE="000"
if [ -n "$HO_COPIED_PATH" ]; then
  HO_MD_CODE=$(curl -s -m 20 -o "$TMP_DIR/athomd" -w '%{http_code}' -X POST "https://api.dropboxapi.com/2/files/get_metadata" \
    -H "Authorization: Bearer $DBX_TOK" -H "Content-Type: application/json" \
    -d "{\"path\":\"$HO_COPIED_PATH\"}")
fi
[ "$HO_UP_CODE" = "200" ] && [ "$HO_SEED" = "2" ] && [ "$HO_GC" = "201" ] && [ "$HO_MEM" = "3" ] && [ "$HOSUB1" = "201" ] && [ "$HO_SR1_OK" = "True" ] && [ "$HO_B_OK" = "True" ] && [ "$HO_MD_CODE" = "200" ] \
  && ok "T-HO-1 copy bridge: reference_dropbox_paths under target root + Dropbox copy verified ($HO_COPIED_PATH)" \
  || bad "T-HO-1 up=$HO_UP_CODE seed=$HO_SEED gc=$HO_GC mem=$HO_MEM sub=$HOSUB1 sr=$HO_SR1_OK bok=$HO_B_OK md=$HO_MD_CODE path=$HO_COPIED_PATH"

# T-HO-2: tagged recipient has NO dropbox_root (not in relay_muses at fanout time)
# -> claim has NO reference_dropbox_paths key, text chain still fans out.
HOQ="$TMP_DIR/acceptance-ho-q.json"
printf '{"group_id":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] ho2 @Acceptance HOA fail-closed"}}' "$HO_GID" > "$HOQ"
HOSUB2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$HOQ")
rm -f "$HOQ"
HO_ACLAIM2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $HO_A_TOKEN" -H 'content-type: application/json' -d '{}')
HO_A2_ID=$(echo "$HO_ACLAIM2" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
HO_A2_CID=$(echo "$HO_ACLAIM2" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
HO_REP="$TMP_DIR/acceptance-ho-rep.json"
printf '{"message_id":"%s","claim_id":"%s","status":"done","output":{"dropbox_paths":["%s"],"notes":null,"text":"HOA hands off to @Acceptance HOC"},"error":null}' "$HO_A2_ID" "$HO_A2_CID" "$HO_SRC_FILE" > "$HO_REP"
HO_SR2=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $HO_A_TOKEN" -H 'content-type: application/json' -d @"$HO_REP")
rm -f "$HO_REP"
HO_SR2_OK=$(echo "$HO_SR2" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")

# Seed HOC into relay_muses AFTER fan-out so HOC can claim its fanned-out row.
HOCB="$TMP_DIR/acceptance-ho-c.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance HOC","token_hash":"%s","dropbox_root":"/acceptance-hoc/"}' \
  "$RELAY_OWNER_ID" "$HO_C_REC" "$HO_C_HASH" > "$HOCB"
HO_CC=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$HOCB")
rm -f "$HOCB"
HO_CCLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $HO_C_TOKEN" -H 'content-type: application/json' -d '{}')
HO_C_OK=$(echo "$HO_CCLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); p=(m.get('params') or {}); print(m.get('id','')!='' and 'reference_dropbox_paths' not in p and p.get('prompt')=='[Acceptance HOA]: HOA hands off to @Acceptance HOC')")
[ "$HOSUB2" = "201" ] && [ "$HO_SR2_OK" = "True" ] && [ "$HO_CC" = "201" ] && [ "$HO_C_OK" = "True" ] \
  && ok "T-HO-2 target without dropbox_root -> no reference_dropbox_paths, text fan-out intact" \
  || bad "T-HO-2 sub=$HOSUB2 sr=$HO_SR2_OK cc=$HO_CC cok=$HO_C_OK claim=$(echo "$HO_CCLAIM" | head -c 200)"

echo "== cleanup T-HO rows + Dropbox test files =="
curl -s -m 20 -X POST "https://api.dropboxapi.com/2/files/delete_v2" -H "Authorization: Bearer $DBX_TOK" -H "Content-Type: application/json" -d "{\"path\":\"/acceptance-ho-${HO_TS}\"}" > /dev/null
curl -s -m 20 -X POST "https://api.dropboxapi.com/2/files/delete_v2" -H "Authorization: Bearer $DBX_TOK" -H "Content-Type: application/json" -d "{\"path\":\"${HO_DST_ROOT}${HO_GID}\"}" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=in.($HO_A_REC,$HO_B_REC,$HO_C_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$RELAY_OWNER_ID&params->>thread_id=eq.$HO_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_groups?id=eq.$HO_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=in.($HO_A_REC,$HO_B_REC,$HO_C_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-HO =="

echo "== T-ATT / T-SP-CUST / T-MIX-GPT / T-REP-ISO =="
ATT_A_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
ATT_B_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
ATT_A_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
ATT_B_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export ATT_A_TOKEN ATT_B_TOKEN
ATT_A_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['ATT_A_TOKEN'].encode()).hexdigest())")
ATT_B_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['ATT_B_TOKEN'].encode()).hexdigest())")
ATTM="$TMP_DIR/acceptance-att-muses.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance ATTA","token_hash":"%s","dropbox_root":"/acceptance-att-a/"}\n{"owner_id":"%s","recipient":"%s","name":"Acceptance ATTB","token_hash":"%s","dropbox_root":"/acceptance-att-b/"}\n' \
  "$RELAY_OWNER_ID" "$ATT_A_REC" "$ATT_A_HASH" "$RELAY_OWNER_ID" "$ATT_B_REC" "$ATT_B_HASH" > "$ATTM"
while IFS= read -r line; do
  printf '%s' "$line" > "$ATTM.one"
  curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_muses" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$ATTM.one"
done < "$ATTM"
rm -f "$ATTM" "$ATTM.one"

ATT_GID=$(python -I -c "import uuid; print(uuid.uuid4())")
ATTG="$TMP_DIR/acceptance-att-group.json"
printf '{"id":"%s","owner_id":"%s","name":"Acceptance ATT Group"}' "$ATT_GID" "$RELAY_OWNER_ID" > "$ATTG"
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$ATTG"
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance ATTA"}\n{"group_id":"%s","muse_recipient":"%s","name":"Acceptance ATTB"}\n' \
  "$ATT_GID" "$ATT_A_REC" "$ATT_GID" "$ATT_B_REC" > "$ATTG"
while IFS= read -r line; do
  printf '%s' "$line" > "$ATTG.one"
  curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_group_members" \
    -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$ATTG.one"
done < "$ATTG"
rm -f "$ATTG" "$ATTG.one"

# T-ATT-1: per-recipient reference_dropbox_paths_by_recipient + cross-root 400
ATTQ="$TMP_DIR/acceptance-att-q1.json"
python -I - "$ATT_GID" "$ATT_A_REC" "$ATT_B_REC" > "$ATTQ" <<'PYEOF'
import json, sys
print(json.dumps({
    "group_id": sys.argv[1],
    "action": "chat",
    "params": {"prompt": "[ACCEPTANCE] att1 @all check files"},
    "reference_dropbox_paths_by_recipient": {
        sys.argv[2]: ["/acceptance-att-a/a.png"],
        sys.argv[3]: ["/acceptance-att-b/b.png"],
    },
}))
PYEOF
ATT1_SUB=$(curl -s -m 20 -o "$TMP_DIR/atatt1" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$ATTQ")
rm -f "$ATTQ"
ATT1_AC=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_A_TOKEN" -H 'content-type: application/json' -d '{}')
ATT1_BC=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_B_TOKEN" -H 'content-type: application/json' -d '{}')
ATT1_AOK=$(echo "$ATT1_AC" | jqpy "import json,sys; p=((json.load(sys.stdin).get('message') or {}).get('params') or {}); print(p.get('reference_dropbox_paths')==['/acceptance-att-a/a.png'])")
ATT1_BOK=$(echo "$ATT1_BC" | jqpy "import json,sys; p=((json.load(sys.stdin).get('message') or {}).get('params') or {}); print(p.get('reference_dropbox_paths')==['/acceptance-att-b/b.png'])")
ATTQ_NEG="$TMP_DIR/acceptance-att-q1neg.json"
python -I - "$ATT_GID" "$ATT_A_REC" > "$ATTQ_NEG" <<'PYEOF'
import json, sys
print(json.dumps({
    "group_id": sys.argv[1],
    "action": "chat",
    "params": {"prompt": "[ACCEPTANCE] att1 @Acceptance ATTA bad root"},
    "reference_dropbox_paths_by_recipient": {
        sys.argv[2]: ["/acceptance-att-b/evil.png"],
    },
}))
PYEOF
ATT1_NEG=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$ATTQ_NEG")
rm -f "$ATTQ_NEG"
[ "$ATT1_SUB" = "201" ] && [ "$ATT1_AOK" = "True" ] && [ "$ATT1_BOK" = "True" ] && [ "$ATT1_NEG" = "400" ] \
  && ok "T-ATT-1 group per-recipient dropbox paths delivered & cross-root rejected (400)" \
  || bad "T-ATT-1 sub=$ATT1_SUB a=$ATT1_AOK b=$ATT1_BOK neg=$ATT1_NEG"

# T-ATT-2: single-recipient reference_dropbox_paths + reply_to
ATTQ2="$TMP_DIR/acceptance-att-q2.json"
python -I - "$ATT_A_REC" > "$ATTQ2" <<'PYEOF'
import json, sys
print(json.dumps({
    "recipient": sys.argv[1],
    "action": "chat",
    "params": {
        "prompt": "[ACCEPTANCE] att2 direct reply",
        "reference_dropbox_paths": ["/acceptance-att-a/ref.txt"],
        "reply_to": {"message_id": "m-1", "sender": "Owner", "excerpt": "Check this"},
    },
}))
PYEOF
ATT2_SUB=$(curl -s -m 20 -o "$TMP_DIR/atatt2" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$ATTQ2")
rm -f "$ATTQ2"
ATT2_AC=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_A_TOKEN" -H 'content-type: application/json' -d '{}')
ATT2_OK=$(echo "$ATT2_AC" | jqpy "import json,sys; p=((json.load(sys.stdin).get('message') or {}).get('params') or {}); r=p.get('reply_to') or {}; print(p.get('reference_dropbox_paths')==['/acceptance-att-a/ref.txt'] and r.get('sender')=='Owner' and p.get('prompt','').startswith('[Replying to Owner: \"Check this\"]\n'))")
ATT2_NEG=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$ATT_A_REC\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] att2 neg\",\"reply_to\":{\"sender\":\"\",\"excerpt\":\"x\"}}}")
[ "$ATT2_SUB" = "201" ] && [ "$ATT2_OK" = "True" ] && [ "$ATT2_NEG" = "400" ] \
  && ok "T-ATT-2 single-recipient dropbox paths + reply_to quote & validation (400)" \
  || bad "T-ATT-2 sub=$ATT2_SUB ok=$ATT2_OK neg=$ATT2_NEG"

# T-REP-ISO: @OtherMuse inside reply_to excerpt does NOT wake OtherMuse
ATTQ_REP="$TMP_DIR/acceptance-rep-iso.json"
python -I - "$ATT_GID" > "$ATTQ_REP" <<'PYEOF'
import json, sys
print(json.dumps({
    "group_id": sys.argv[1],
    "action": "chat",
    "params": {
        "prompt": "[ACCEPTANCE] rep iso @Acceptance ATTA check",
        "reply_to": {"sender": "Acceptance ATTB", "excerpt": "Earlier @Acceptance ATTB note"},
    },
}))
PYEOF
REP_SUB=$(curl -s -m 20 -o "$TMP_DIR/atrep" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$ATTQ_REP")
rm -f "$ATTQ_REP"
REP_IDS_N=$(cat "$TMP_DIR/atrep" | jqpy "import json,sys; print(len(json.load(sys.stdin).get('message_ids',[])))")
REP_B=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_B_TOKEN" -H 'content-type: application/json' -d '{}')
REP_BN=$(echo "$REP_B" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
REP_A=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_A_TOKEN" -H 'content-type: application/json' -d '{}')
REP_AOK=$(echo "$REP_A" | jqpy "import json,sys; p=((json.load(sys.stdin).get('message') or {}).get('params') or {}); print('Replying to Acceptance ATTB' in p.get('prompt','') and (p.get('reply_to') or {}).get('sender')=='Acceptance ATTB')")
[ "$REP_SUB" = "201" ] && [ "$REP_IDS_N" = "1" ] && [ "$REP_BN" = "True" ] && [ "$REP_AOK" = "True" ] \
  && ok "T-REP-ISO @Mention inside reply_to excerpt does not route to mentioned agent" \
  || bad "T-REP-ISO sub=$REP_SUB ids=$REP_IDS_N b_null=$REP_BN a_ok=$REP_AOK"

# T-SP-CUST: custom relay_groups.rules is preserved on submit_message
CUST_GID=$(python -I -c "import uuid; print(uuid.uuid4())")
CUSTG="$TMP_DIR/acceptance-cust-group.json"
printf '{"id":"%s","owner_id":"%s","name":"Acceptance Custom Rules","rules":"CUSTOM_RULES_DO_NOT_OVERWRITE"}' "$CUST_GID" "$RELAY_OWNER_ID" > "$CUSTG"
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$CUSTG"
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance ATTA"}' "$CUST_GID" "$ATT_A_REC" > "$CUSTG"
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_group_members" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$CUSTG"
rm -f "$CUSTG"
CUST_SUB=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"group_id\":\"$CUST_GID\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] sp cust hello\"}}")
CUST_RULES=$(curl -s -m 20 "$BASE/rest/v1/relay_groups?select=rules&id=eq.$CUST_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; rows=json.load(sys.stdin); print((rows[0].get('rules') or '') if rows else '')")
[ "$CUST_SUB" = "201" ] && [ "$CUST_RULES" = "CUSTOM_RULES_DO_NOT_OVERWRITE" ] \
  && ok "T-SP-CUST custom group rules preserved without overwrite" \
  || bad "T-SP-CUST sub=$CUST_SUB rules=[$CUST_RULES]"

# T-MIX-GPT: mixed conversation rules mention OpenAI collaborator without @ + OpenAI replies merge into group.history
MIX_PID=$(python -I -c "import uuid; print(uuid.uuid4())")
MIX_GID=$(python -I -c "import uuid; print(uuid.uuid4())")
MIX_CID=$(python -I -c "import uuid; print(uuid.uuid4())")
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_projects" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"id\":\"$MIX_PID\",\"owner_id\":\"$RELAY_OWNER_ID\",\"name\":\"Acceptance Mix Project\"}"
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"id\":\"$MIX_GID\",\"owner_id\":\"$RELAY_OWNER_ID\",\"name\":\"Acceptance Mix Group\"}"
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_group_members" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"group_id\":\"$MIX_GID\",\"muse_recipient\":\"$ATT_A_REC\",\"name\":\"Acceptance ATTA\"}"
MIXC="$TMP_DIR/acceptance-mix-conv.json"
python -I - "$MIX_CID" "$MIX_PID" "$RELAY_OWNER_ID" "$MIX_GID" "$ATT_A_REC" > "$MIXC" <<'PYEOF'
import json, sys
print(json.dumps({
    "id": sys.argv[1],
    "project_id": sys.argv[2],
    "owner_id": sys.argv[3],
    "title": "Acceptance Mix Conv",
    "mode": "mixed",
    "group_id": sys.argv[4],
    "system_prompt": "Shared mix prompt",
    "participants": [
        {"kind": "muse", "ref": sys.argv[5], "name": "Acceptance ATTA"},
        {"kind": "openai", "ref": "11111111-1111-4111-8111-111111111111", "name": "HelperGPT"},
    ],
}))
PYEOF
curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_conversations" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$MIXC"
rm -f "$MIXC"

MIX_SUB1=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"group_id\":\"$MIX_GID\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] mix m1 untagged\"}}")
MIX_RULES=$(curl -s -m 20 "$BASE/rest/v1/relay_groups?select=rules&id=eq.$MIX_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
MIX_RULES_OK=$(echo "$MIX_RULES" | jqpy "import json,sys; rows=json.load(sys.stdin); r=(rows[0].get('rules') or '') if rows else ''; print('HelperGPT' in r and '@HelperGPT' not in r)")

curl -s -m 20 -o /dev/null -X POST "$BASE/rest/v1/relay_openai_messages" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"conversation_id\":\"$MIX_CID\",\"owner_id\":\"$RELAY_OWNER_ID\",\"role\":\"agent\",\"agent_name\":\"HelperGPT\",\"content\":\"GPT analysis ready\",\"status\":\"done\"}"

MIX_SUB2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"group_id\":\"$MIX_GID\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] mix m2 @Acceptance ATTA review\"}}")
MIX_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $ATT_A_TOKEN" -H 'content-type: application/json' -d '{}')
MIX_HIST_OK=$(echo "$MIX_CLAIM" | jqpy "import json,sys; h=(json.load(sys.stdin).get('group') or {}).get('history') or []; print(any(i.get('kind')=='muse' and i.get('from')=='HelperGPT' and i.get('text')=='GPT analysis ready' for i in h))")
[ "$MIX_SUB1" = "201" ] && [ "$MIX_SUB2" = "201" ] && [ "$MIX_RULES_OK" = "True" ] && [ "$MIX_HIST_OK" = "True" ] \
  && ok "T-MIX-GPT mixed rules name OpenAI agent without @ + OpenAI reply merged into group.history" \
  || bad "T-MIX-GPT sub1=$MIX_SUB1 sub2=$MIX_SUB2 rules_ok=$MIX_RULES_OK hist_ok=$MIX_HIST_OK"

echo "== cleanup T-ATT / T-SP-CUST / T-MIX-GPT / T-REP-ISO =="
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_projects?id=eq.$MIX_PID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=in.($ATT_A_REC,$ATT_B_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$RELAY_OWNER_ID&params->>thread_id=in.($ATT_GID,$CUST_GID,$MIX_GID)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_groups?id=in.($ATT_GID,$CUST_GID,$MIX_GID)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=in.($ATT_A_REC,$ATT_B_REC)" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-ATT / T-SP-CUST / T-MIX-GPT / T-REP-ISO =="

echo "== T-LG prep: dedicated legacy muse (live Nyx daemon cannot race this queue) =="
LG_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
LG_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export LG_TOKEN
LG_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['LG_TOKEN'].encode()).hexdigest())")
LGB="$TMP_DIR/acceptance-lg-muse.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance LG","token_hash":"%s","dropbox_root":"/acceptance-lg/"}' \
  "$RELAY_OWNER_ID" "$LG_REC" "$LG_HASH" > "$LGB"
LGC=$(curl -s -m 20 -o "$TMP_DIR/atlg" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$LGB")
rm -f "$LGB"
[ "$LGC" = "201" ] && ok "T-LGa legacy muse seeded -> 201 (own queue)" || bad "T-LGa seed got $LGC: $(head -c 200 "$TMP_DIR/atlg")"

echo "== T-UC: machine command param on chat (/usage quota-check flow) =="
UCSUB=$(curl -s -m 20 -o "$TMP_DIR/atuc" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] uc direct\",\"command\":\"usage\"}}")
UC_ID=$(cat "$TMP_DIR/atuc" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
UCROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=params&id=eq.$UC_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
UC_OK=$(echo "$UCROW" | jqpy "import json,sys; rows=json.load(sys.stdin); p=(rows[0]['params'] if rows else {}); print(len(rows)==1 and p.get('command')=='usage' and p.get('prompt')=='[ACCEPTANCE] uc direct')")
[ "$UCSUB" = "201" ] && [ "$UC_OK" = "True" ] && ok "T-UCa direct chat command=usage -> 201, signed params carry it" || bad "T-UCa got $UCSUB row=$UCROW"
# The LG queue must be empty again before T2/T4 (claim ordering asserts on it).
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$UC_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null

UCBAD=$(curl -s -m 20 -o "$TMP_DIR/atucb" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] uc hack\",\"command\":\"hack\"}}")
UCB_ERR=$(cat "$TMP_DIR/atucb" | jqpy "import json,sys; print(json.load(sys.stdin).get('error',''))")
UCB_N=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id&params->>prompt=eq.%5BACCEPTANCE%5D%20uc%20hack" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(len(json.load(sys.stdin)))")
[ "$UCBAD" = "400" ] && echo "$UCB_ERR" | grep -q 'command' && [ "$UCB_N" = "0" ] && ok "T-UCb command='hack' -> 400 (no row created)" || bad "T-UCb got $UCBAD err=$UCB_ERR rows=$UCB_N"

# Group fan-out must bake the command into the HMAC-signed params at insert
# time (params can never be patched onto rows afterwards). Minimal group:
# LG's muse row is reused as the single member, so @Acceptance LG resolves.
UCG="$TMP_DIR/acceptance-uc-group.json"
UC_GID=$(python -I -c "import uuid; print(uuid.uuid4())")
printf '{"id":"%s","owner_id":"%s","name":"Acceptance UC Group"}' "$UC_GID" "$RELAY_OWNER_ID" > "$UCG"
UCGC=$(curl -s -m 20 -o "$TMP_DIR/atucg" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_groups" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$UCG")
rm -f "$UCG"
printf '{"group_id":"%s","muse_recipient":"%s","name":"Acceptance LG"}' "$UC_GID" "$LG_REC" > "$UCG"
UCMC=$(curl -s -m 20 -o "$TMP_DIR/atucg2" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_group_members" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$UCG")
rm -f "$UCG"
UCSUB2=$(curl -s -m 20 -o "$TMP_DIR/atucg3" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"group_id\":\"$UC_GID\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] uc group @Acceptance LG usage\",\"command\":\"usage\"}}")
UCGROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=params&recipient=eq.$LG_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
UCG_OK=$(echo "$UCGROW" | jqpy "import json,sys; rows=json.load(sys.stdin); p=(rows[0]['params'] if rows else {}); print(len(rows)==1 and p.get('command')=='usage' and p.get('thread_id')=='$UC_GID')")
[ "$UCGC" = "201" ] && [ "$UCMC" = "201" ] && [ "$UCSUB2" = "201" ] && [ "$UCG_OK" = "True" ] && ok "T-UCc group fan-out @Acceptance LG -> 201, command carried in signed params" || bad "T-UCc group=$UCGC member=$UCMC sub=$UCSUB2 row=$UCGROW"
# Cleanup: messages (LG delivery + owner rows by thread_id) first — deleting
# them cascades the relay_group_posts rows — then the group cascades members.
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$LG_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?recipient=eq.$RELAY_OWNER_ID&params->>thread_id=eq.$UC_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_groups?id=eq.$UC_GID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null

# T-UCd: dedicated action='command' submit -> claim -> empty result rejected (400) -> JSON-only output.text result accepted (200)
UCCMD_SUB=$(curl -s -m 20 -o "$TMP_DIR/atucd" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"command\",\"params\":{\"command\":\"usage\",\"prompt\":\"/usage\"}}")
UCCMD_ID=$(cat "$TMP_DIR/atucd" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
UCCMD_ROW=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=action,params&id=eq.$UCCMD_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
UCCMD_OK=$(echo "$UCCMD_ROW" | jqpy "import json,sys; rows=json.load(sys.stdin); print(len(rows)==1 and rows[0].get('action')=='command' and (rows[0].get('params') or {}).get('command')=='usage')")
UCCMD_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d '{}')
UCCMD_CID=$(echo "$UCCMD_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id','') if m.get('id')=='$UCCMD_ID' and m.get('action')=='command' else '')")
UCCMD_EMPTY=$(curl -s -m 20 -o "$TMP_DIR/atucd_e" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$UCCMD_ID\",\"claim_id\":\"$UCCMD_CID\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null,\"text\":null}}")
UCCMD_DONE=$(curl -s -m 20 -o "$TMP_DIR/atucd_d" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$UCCMD_ID\",\"claim_id\":\"$UCCMD_CID\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null,\"text\":\"{\\\"command\\\":\\\"usage\\\",\\\"weekly_used_percent\\\":12}\"}}")
[ "$UCCMD_SUB" = "201" ] && [ "$UCCMD_OK" = "True" ] && [ -n "$UCCMD_CID" ] && [ "$UCCMD_EMPTY" = "400" ] && [ "$UCCMD_DONE" = "200" ] && ok "T-UCd action='command' submit/claim/JSON-only result -> 200" || bad "T-UCd sub=$UCCMD_SUB ok=$UCCMD_OK cid=$UCCMD_CID empty=$UCCMD_EMPTY done=$UCCMD_DONE"
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$UCCMD_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null

# T-UCe: action='command' missing command or invalid prompt -> 400
UCCMD_BAD=$(curl -s -m 20 -o "$TMP_DIR/atuce" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"command\",\"params\":{\"prompt\":\"/usage\"}}")
UCCMD_BADP=$(curl -s -m 20 -o "$TMP_DIR/atuce2" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"command\",\"params\":{\"command\":\"usage\",\"prompt\":\"other\"}}")
[ "$UCCMD_BAD" = "400" ] && [ "$UCCMD_BADP" = "400" ] && ok "T-UCe action='command' bad params -> 400" || bad "T-UCe got bad=$UCCMD_BAD badp=$UCCMD_BADP"

# T-UCf: X-Relay-Version/X-Patch-Seq heartbeat headers + command='version' persist onto relay_muses
VER_HDR_CODE=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/claim_message" \
  -H "x-relay-token: $LG_TOKEN" -H "x-relay-version: 1.1.0" -H "x-patch-seq: 1" \
  -H 'content-type: application/json' -d '{}')
VER_HDR_MUSE=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=relay_version,patch_seq&recipient=eq.$LG_REC" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
VER_HDR_OK=$(echo "$VER_HDR_MUSE" | jqpy "import json,sys; rows=json.load(sys.stdin); print(len(rows)==1 and rows[0].get('relay_version')=='1.1.0' and rows[0].get('patch_seq')==1)")

UCVER_SUB=$(curl -s -m 20 -o "$TMP_DIR/atucf" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"command\",\"params\":{\"command\":\"version\",\"prompt\":\"/version\"}}")
UCVER_ID=$(cat "$TMP_DIR/atucf" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
UCVER_CLAIM=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d '{}')
UCVER_CID=$(echo "$UCVER_CLAIM" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id','') if m.get('id')=='$UCVER_ID' and m.get('action')=='command' else '')")
UCVER_DONE=$(curl -s -m 20 -o "$TMP_DIR/atucf_d" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$UCVER_ID\",\"claim_id\":\"$UCVER_CID\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null,\"text\":\"{\\\"command\\\":\\\"version\\\",\\\"semver\\\":\\\"1.1.1\\\",\\\"patch_seq\\\":2,\\\"features\\\":{\\\"no_dropbox_delete\\\":true},\\\"code_sha256\\\":\\\"abcdef0123456789abcdef0123456789\\\"}\"}}")
VER_CMD_MUSE=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=relay_version,patch_seq,relay_features,relay_code_sha256&recipient=eq.$LG_REC" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
VER_CMD_OK=$(echo "$VER_CMD_MUSE" | jqpy "import json,sys; rows=json.load(sys.stdin); r=rows[0] if rows else {}; print(r.get('relay_version')=='1.1.1' and r.get('patch_seq')==2 and (r.get('relay_features') or {}).get('no_dropbox_delete') is True and r.get('relay_code_sha256')=='abcdef0123456789abcdef0123456789')")
[ "$VER_HDR_CODE" = "200" ] && [ "$VER_HDR_OK" = "True" ] && [ "$UCVER_SUB" = "201" ] && [ -n "$UCVER_CID" ] && [ "$UCVER_DONE" = "200" ] && [ "$VER_CMD_OK" = "True" ] && ok "T-UCf heartbeat headers + command='version' update relay_muses" || bad "T-UCf hdr=$VER_HDR_CODE/$VER_HDR_OK sub=$UCVER_SUB cid=$UCVER_CID done=$UCVER_DONE muse=$VER_CMD_MUSE"
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$UCVER_ID" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-UC =="

echo "== T2: signed submit -> 201 + message_id + pending row =="
SUB_BODY="{\"recipient\":\"$LG_REC\",\"action\":\"image\",\"params\":{\"prompt\":\"[ACCEPTANCE] t2 image\",\"aspect_ratio\":\"1:1\",\"count\":1,\"reference_storage_paths\":[]}}"
SUB=$(curl -s -m 20 -o "$TMP_DIR/at2" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d "$SUB_BODY")
MSG_A=$(cat "$TMP_DIR/at2" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
SUB2=$(curl -s -m 20 -o "$TMP_DIR/at2b" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"video\",\"params\":{\"prompt\":\"[ACCEPTANCE] t3 tamper\",\"aspect_ratio\":\"16:9\",\"duration_seconds\":5,\"reference_storage_paths\":[]}}")
MSG_B=$(cat "$TMP_DIR/at2b" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
if [ "$SUB" = "201" ] && [ -n "$MSG_A" ] && [ "$SUB2" = "201" ] && [ -n "$MSG_B" ]; then
  ok "T2 submit -> 201, message_id A=$MSG_A / B=$MSG_B"
else
  bad "T2 submit got ($SUB / $SUB2): $(head -c 200 "$TMP_DIR/at2")"; exit 1
fi
SA=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id,status&id=eq.$MSG_A" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
SB=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id,status&id=eq.$MSG_B" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
if echo "$SA" | grep -q '"pending"' && echo "$SB" | grep -q '"pending"'; then
  ok "T2 both rows pending in relay_messages"
else
  bad "T2 rows not pending: $SA / $SB"
fi

echo "== T3 prep: tamper B params via service key, then claim =="
curl -s -m 20 -X PATCH "$BASE/rest/v1/relay_messages?id=eq.$MSG_B" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' \
  -d '{"params":{"prompt":"[TAMPERED] evil","aspect_ratio":"16:9","duration_seconds":5,"reference_storage_paths":[]}}' > /dev/null
CLAIM1=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d '{}')
C1_ID=$(echo "$CLAIM1" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
C1_CLAIM=$(echo "$CLAIM1" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
[ "$C1_ID" = "$MSG_A" ] && [ -n "$C1_CLAIM" ] && ok "T4a claim#1 returned A with claim_id" || bad "T4a claim#1: $(echo "$CLAIM1" | head -c 200)"
CLAIM2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d '{}')
C2_NULL=$(echo "$CLAIM2" | jqpy "import json,sys; print(json.load(sys.stdin).get('message') is None)")
[ "$C2_NULL" = "True" ] && ok "T4b claim#2 -> message:null (no duplicate)" || bad "T4b claim#2: $(echo "$CLAIM2" | head -c 200)"
BB=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=status&id=eq.$MSG_B" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
RB=$(curl -s -m 20 "$BASE/rest/v1/relay_results?select=status,error&message_id=eq.$MSG_B" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
if echo "$BB" | grep -q '"failed"' && echo "$RB" | grep -q 'invalid_signature'; then
  ok "T3 tampered B -> failed + invalid_signature result"
else
  bad "T3 tamper verdict: msg=$BB result=$RB"
fi

echo "== T5: submit_result with wrong claim_id -> 409 =="
c=$(curl -s -m 20 -o "$TMP_DIR/at5" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$MSG_A\",\"claim_id\":\"00000000-0000-0000-0000-000000000000\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null},\"error\":null}")
ERR5=$(cat "$TMP_DIR/at5" | jqpy "import json,sys; print(json.load(sys.stdin).get('error',''))")
[ "$c" = "409" ] && ok "T5 wrong claim_id -> 409 ($ERR5)" || bad "T5 got $c: $(head -c 200 "$TMP_DIR/at5")"

echo "== T-media-neg: image done without dropbox_paths must 400 =="
c=$(curl -s -m 20 -o "$TMP_DIR/atm" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result"   -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json'   -d "{\"message_id\":\"$MSG_A\",\"claim_id\":\"$C1_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null},\"error\":null}")
[ "$c" = "400" ] && ok "T-media-neg image done w/o paths -> 400" || bad "T-media-neg got $c: $(head -c 200 "$TMP_DIR/atm")"

echo "== bonus: happy-path submit_result with correct claim_id =="
RES=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$MSG_A\",\"claim_id\":\"$C1_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[\"/acceptance-lg/2026-11-27_acceptance.png\"],\"notes\":\"acceptance test\"},\"error\":null}")
AOK=$(echo "$RES" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
AA=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=status&id=eq.$MSG_A" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
[ "$AOK" = "True" ] && echo "$AA" | grep -q '"done"' && ok "bonus: correct claim -> done + row done" || bad "bonus: res=$RES row=$AA"

echo "== T6: chat action end-to-end =="
SUBC=$(curl -s -m 20 -o "$TMP_DIR/at6" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] t6 chat\"}}")
MSG_C=$(cat "$TMP_DIR/at6" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
if [ "$SUBC" = "201" ] && [ -n "$MSG_C" ]; then
  ok "T6a chat submit -> 201, message_id C=$MSG_C"
else
  bad "T6a chat submit got $SUBC: $(head -c 200 "$TMP_DIR/at6")"
fi
CLAIMC=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_message" -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d '{}')
C_ID=$(echo "$CLAIMC" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('id',''))")
C_CLAIM=$(echo "$CLAIMC" | jqpy "import json,sys; m=(json.load(sys.stdin).get('message') or {}); print(m.get('claim_id',''))")
if [ "$C_ID" = "$MSG_C" ] && [ -n "$C_CLAIM" ]; then
  ok "T6b chat claim -> claimed with claim_id"
else
  bad "T6b chat claim: $(echo "$CLAIMC" | head -c 200)"
fi
echo "== T-chat-neg: chat done without text must 400 =="
c=$(curl -s -m 20 -o "$TMP_DIR/atcn" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result"   -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json'   -d "{\"message_id\":\"$MSG_C\",\"claim_id\":\"$C_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[],\"notes\":null,\"text\":\"   \"},\"error\":null}")
[ "$c" = "400" ] && ok "T-chat-neg chat done w/o text -> 400" || bad "T-chat-neg got $c: $(head -c 200 "$TMP_DIR/atcn")"

RESC_BODY="$TMP_DIR/acceptance-res-body.json"
# Write the result body as pure-ASCII JSON (\uXXXX escapes) to a file — passing
# Vietnamese as curl argv gets mangled by Windows codepage, and python stdout
# defaults to cp1252, so argv/stdout are both avoided here. The server unescapes
# to the exact Unicode string.
python -I - "$MSG_C" "$C_CLAIM" > "$RESC_BODY" <<'PYEOF'
import json, sys
print(json.dumps({
    "message_id": sys.argv[1],
    "claim_id": sys.argv[2],
    "status": "done",
    "output": {"dropbox_paths": [], "notes": None,
               "text": "Tiếng Việt có dấu — kiểm tra UTF-8 100%"},
    "error": None,
}))
PYEOF
RESC=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' -d @"$RESC_BODY")
rm -f "$RESC_BODY"
COK=$(echo "$RESC" | jqpy "import json,sys; print(json.load(sys.stdin).get('ok', False))")
CT=$(curl -s -m 20 "$BASE/rest/v1/relay_results?select=output&message_id=eq.$MSG_C" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | python -X utf8 -I -c '
import json, sys
rows = json.load(sys.stdin)
want = "Ti\u1ebfng Vi\u1ec7t c\u00f3 d\u1ea5u \u2014 ki\u1ec3m tra UTF-8 100%"
got = (rows[0]["output"] or {}).get("text") if rows else None
print("UTF8_EXACT" if got == want else "MISMATCH:" + repr(got))')
echo "$CT" | grep -q "UTF8_EXACT" && [ "$COK" = "True" ] && ok "T6c chat result with output.text -> done + UTF-8 round-trip exact" || bad "T6c chat result: res=$RESC row=$CT"

echo "== T7: invalid action must be 400 =="
c=$(curl -s -m 20 -o "$TMP_DIR/at7" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"audio\",\"params\":{\"prompt\":\"x\"}}")
[ "$c" = "400" ] && ok "T7 action 'audio' -> 400" || bad "T7 got $c: $(head -c 200 "$TMP_DIR/at7")"

echo "== T8: dropbox_paths outside new prefix must be 400 =="
c=$(curl -s -m 20 -o "$TMP_DIR/at8" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_result" \
  -H "x-relay-token: $LG_TOKEN" -H 'content-type: application/json' \
  -d "{\"message_id\":\"$MSG_C\",\"claim_id\":\"$C_CLAIM\",\"status\":\"done\",\"output\":{\"dropbox_paths\":[\"/MuseRelay/outputs/old/old.png\"],\"notes\":null,\"text\":\"x\"},\"error\":null}")
[ "$c" = "400" ] && ok "T8 old prefix /MuseRelay/outputs/ -> 400" || bad "T8 got $c: $(head -c 200 "$TMP_DIR/at8")"

echo "== T9: thread_id accepted + bad thread_id rejected =="
SUBT=$(curl -s -m 20 -o "$TMP_DIR/at9a" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"image\",\"params\":{\"prompt\":\"[ACCEPTANCE] t9 thread\",\"thread_id\":\"cat-climbing-01\",\"reference_storage_paths\":[]}}")
MSG_T=$(cat "$TMP_DIR/at9a" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
[ "$SUBT" = "201" ] && [ -n "$MSG_T" ] && ok "T9a submit with thread_id -> 201" || bad "T9a got $SUBT: $(head -c 200 "$TMP_DIR/at9a")"
c=$(curl -s -m 20 -o "$TMP_DIR/at9b" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' \
  -d "{\"recipient\":\"$LG_REC\",\"action\":\"image\",\"params\":{\"prompt\":\"[ACCEPTANCE] t9 bad\",\"thread_id\":\"bad id!!\",\"reference_storage_paths\":[]}}")
[ "$c" = "400" ] && ok "T9b bad thread_id -> 400" || bad "T9b got $c: $(head -c 200 "$TMP_DIR/at9b")"

echo "== T10: recipient mismatch -> 403 / match -> 201 =="
c=$(curl -s -m 20 -o "$TMP_DIR/at10a" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message"   -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json'   -d '{"recipient":"00000000-0000-0000-0000-000000000000","action":"chat","params":{"prompt":"[ACCEPTANCE] t10 mismatch"}}')
[ "$c" = "403" ] && ok "T10a wrong recipient -> 403" || bad "T10a got $c: $(head -c 200 "$TMP_DIR/at10a")"
T10B="$TMP_DIR/acceptance-t10b.json"
printf '{"recipient":"%s","action":"chat","params":{"prompt":"[ACCEPTANCE] t10 match"}}' "$LG_REC" > "$T10B"
SUBR=$(curl -s -m 20 -o "$TMP_DIR/at10b" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message"   -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json'   -d @"$T10B")
rm -f "$T10B"
MSG_R=$(cat "$TMP_DIR/at10b" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
[ "$SUBR" = "201" ] && [ -n "$MSG_R" ] && ok "T10b correct recipient -> 201" || bad "T10b got $SUBR: $(head -c 200 "$TMP_DIR/at10b")"

echo "== T11: rich chat (document/csv/thread) -> 201 =="
SUBD=$(curl -s -m 20 -o "$TMP_DIR/at11" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_message"   -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json'   -d "{\"recipient\":\"$LG_REC\",\"action\":\"chat\",\"params\":{\"prompt\":\"[ACCEPTANCE] t11 doc\",\"thread_id\":\"t11-doc\",\"resource_type\":\"document\",\"output_format\":\"csv\"}}")
MSG_D=$(cat "$TMP_DIR/at11" | jqpy "import json,sys; print(json.load(sys.stdin).get('message_id',''))")
[ "$SUBD" = "201" ] && [ -n "$MSG_D" ] && ok "T11 rich chat -> 201" || bad "T11 got $SUBD: $(head -c 200 "$TMP_DIR/at11")"

echo "== T-PATCH: Ed25519 maintenance patch channel =="
c=$(curl -s -m 20 -o "$TMP_DIR/atp1a" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T-PATCH-a1 submit_patch no-auth -> 401" || bad "T-PATCH-a1 got $c: $(head -c 120 "$TMP_DIR/atp1a")"
c=$(curl -s -m 20 -o "$TMP_DIR/atp1b" -w '%{http_code}' -X POST "$BASE/functions/v1/claim_patch" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T-PATCH-a2 claim_patch no-token -> 401" || bad "T-PATCH-a2 got $c: $(head -c 120 "$TMP_DIR/atp1b")"
c=$(curl -s -m 20 -o "$TMP_DIR/atp1c" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch_result" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T-PATCH-a3 submit_patch_result no-token -> 401" || bad "T-PATCH-a3 got $c: $(head -c 120 "$TMP_DIR/atp1c")"

PM_REC=$(python -I -c "import uuid; print(uuid.uuid4())")
PM_RELAY_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
PM_PATCH_TOKEN=$(python -I -c "import secrets; print(secrets.token_hex(32))")
export PM_RELAY_TOKEN PM_PATCH_TOKEN
PM_RELAY_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['PM_RELAY_TOKEN'].encode()).hexdigest())")
PM_PATCH_HASH=$(python -I -c "import hashlib,os; print(hashlib.sha256(os.environ['PM_PATCH_TOKEN'].encode()).hexdigest())")
PM_BODY="$TMP_DIR/acceptance-pm-muse.json"
printf '{"owner_id":"%s","recipient":"%s","name":"Acceptance Patch Muse","token_hash":"%s","patch_token_hash":"%s","dropbox_root":"/acceptance-patch/","relay_version":"1.0.0","patch_seq":0}' \
  "$RELAY_OWNER_ID" "$PM_REC" "$PM_RELAY_HASH" "$PM_PATCH_HASH" > "$PM_BODY"
PMC=$(curl -s -m 20 -o "$TMP_DIR/atpm_reg" -w '%{http_code}' -X POST "$BASE/rest/v1/relay_muses" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -H 'Prefer: return=minimal' -d @"$PM_BODY")
rm -f "$PM_BODY"
[ "$PMC" = "201" ] && ok "T-PATCH-reg registered test muse with patch_token_hash" || bad "T-PATCH-reg got $PMC: $(head -c 150 "$TMP_DIR/atpm_reg")"

# Invalid/unknown x-relay-token must be rejected by claim_patch -> 401
c=$(curl -s -m 20 -o "$TMP_DIR/atp_iso" -w '%{http_code}' -X POST "$BASE/functions/v1/claim_patch" \
  -H "x-relay-token: invalid_patch_token_0000" -H 'content-type: application/json' -d '{}')
[ "$c" = "401" ] && ok "T-PATCH-b invalid x-relay-token rejected by claim_patch -> 401" || bad "T-PATCH-b got $c"

# Float rejected by client sign-patch.py AND server submit_patch
python3 - "$PM_REC" > "$TMP_DIR/pm_float.json" <<'PYEOF'
import datetime, json, sys, uuid
now = datetime.datetime.now(datetime.timezone.utc)
print(json.dumps({
    "patch_id": str(uuid.uuid4()),
    "recipient_id": sys.argv[1],
    "version_seq": 1,
    "semver": "1.1.0",
    "direction": "upgrade",
    "issued_at": now.isoformat(),
    "expires_at": (now + datetime.timedelta(hours=2)).isoformat(),
    "nonce": "nonce_float_test_01",
    "operations": [{"type": "replace_text", "path": "relay.py", "old_text": "a", "new_text": "b", "expected_count": 1.5}],
    "artifact_sha256": None,
}))
PYEOF
if python3 scripts/sign-patch.py sign --private-key data/owner_patch_private.pem --manifest "$TMP_DIR/pm_float.json" --out "$TMP_DIR/pm_float_signed.json" 2>/dev/null; then
  bad "T-PATCH-c1 sign-patch.py accepted float"
else
  ok "T-PATCH-c1 sign-patch.py rejected float"
fi
python3 - "$TMP_DIR/pm_float.json" > "$TMP_DIR/pm_float_req.json" <<'PYEOF'
import base64, json, sys
m = json.load(open(sys.argv[1]))
print(json.dumps({"manifest": m, "signature": base64.b64encode(b"\x01" * 64).decode()}))
PYEOF
c=$(curl -s -m 20 -o "$TMP_DIR/atp_flt" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm_float_req.json")
[ "$c" = "400" ] && ok "T-PATCH-c2 server rejected float in manifest -> 400" || bad "T-PATCH-c2 got $c: $(head -c 150 "$TMP_DIR/atp_flt")"

# Helper to build signed patch manifest JSON via python3 scripts/sign-patch.py
make_signed_patch() {
  local rec="$1" seq="$2" ver="$3" dir="$4" out="$5" tseq="${6:-}" tver="${7:-}" ops="${8:-}"
  python3 - "$rec" "$seq" "$ver" "$dir" "$TMP_DIR/pm_raw.json" "$tseq" "$tver" "$ops" <<'PYEOF'
import datetime, json, sys, uuid
rec, seq, ver, dir_, raw_path, tseq, tver, ops_json = sys.argv[1:9]
now = datetime.datetime.now(datetime.timezone.utc)
m = {
    "patch_id": str(uuid.uuid4()),
    "recipient_id": rec,
    "version_seq": int(seq),
    "semver": ver,
    "direction": dir_,
    "target_patch_seq": int(tseq) if tseq else None,
    "target_semver": tver if tver else None,
    "issued_at": now.isoformat(),
    "expires_at": (now + datetime.timedelta(hours=4)).isoformat(),
    "nonce": f"nonce_{uuid.uuid4().hex[:16]}",
    "operations": json.loads(ops_json) if ops_json else [{"type": "run_test", "suite": "smoke"}],
    "artifact_sha256": None,
}
with open(raw_path, "w", encoding="utf-8") as f:
    json.dump(m, f)
PYEOF
  python3 scripts/sign-patch.py sign --private-key data/owner_patch_private.pem --manifest "$TMP_DIR/pm_raw.json" --out "$out" > /dev/null
}

# Bad signature -> 403 invalid_signature
make_signed_patch "$PM_REC" 1 "1.1.0" "upgrade" "$TMP_DIR/pm1_signed.json"
python3 - "$TMP_DIR/pm1_signed.json" > "$TMP_DIR/pm1_badsig.json" <<'PYEOF'
import base64, json, sys
d = json.load(open(sys.argv[1]))
raw = bytearray(base64.b64decode(d["signature"]))
raw[0] ^= 0xff
d["signature"] = base64.b64encode(bytes(raw)).decode()
print(json.dumps(d))
PYEOF
c=$(curl -s -m 20 -o "$TMP_DIR/atp_bsig" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm1_badsig.json")
[ "$c" = "403" ] && ok "T-PATCH-d tampered Ed25519 signature -> 403" || bad "T-PATCH-d got $c: $(head -c 150 "$TMP_DIR/atp_bsig")"

# Unknown recipient -> 403 recipient_mismatch
make_signed_patch "00000000-0000-4000-8000-000000000000" 1 "1.1.0" "upgrade" "$TMP_DIR/pm_foreign.json"
c=$(curl -s -m 20 -o "$TMP_DIR/atp_for" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm_foreign.json")
[ "$c" = "403" ] && ok "T-PATCH-e foreign recipient -> 403" || bad "T-PATCH-e got $c: $(head -c 150 "$TMP_DIR/atp_for")"

# Submit signed upgrade (seq 1 -> 1.1.0), claim_patch, submit_patch_result
c=$(curl -s -m 20 -o "$TMP_DIR/atp_sub1" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm1_signed.json")
PM1_ID=$(cat "$TMP_DIR/atp_sub1" | jqpy "import json,sys; print(json.load(sys.stdin).get('id',''))")
[ "$c" = "201" ] && [ -n "$PM1_ID" ] && ok "T-PATCH-f submit signed upgrade (1.1.0, seq 1) -> 201" || bad "T-PATCH-f got $c: $(head -c 150 "$TMP_DIR/atp_sub1")"

CL1=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}')
CL1_ID=$(echo "$CL1" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('id',''))")
CL1_CLAIM=$(echo "$CL1" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('claim_id',''))")
CL1_DIR=$(echo "$CL1" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('direction',''))")
[ "$CL1_ID" = "$PM1_ID" ] && [ -n "$CL1_CLAIM" ] && [ "$CL1_DIR" = "upgrade" ] && ok "T-PATCH-g1 claim_patch acquired seq 1 upgrade" || bad "T-PATCH-g1 cl=$CL1"

CL_EMPTY=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}' | jqpy "import json,sys; print(json.load(sys.stdin).get('patch'))")
[ "$CL_EMPTY" = "None" ] && ok "T-PATCH-g2 second claim_patch while processing -> null" || bad "T-PATCH-g2 got $CL_EMPTY"

c=$(curl -s -m 20 -o "$TMP_DIR/atp_res1" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch_result" \
  -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' \
  -d "{\"patch_id\":\"$PM1_ID\",\"claim_id\":\"$CL1_CLAIM\",\"status\":\"applied\",\"result\":{\"semver\":\"1.1.0\",\"patch_seq\":1}}")
PM_MUSE_STATE=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=relay_version,patch_seq&recipient=eq.$PM_REC" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
  | jqpy "import json,sys; r=json.load(sys.stdin)[0]; print(r.get('relay_version'), r.get('patch_seq'))")
[ "$c" = "201" ] && [ "$PM_MUSE_STATE" = "1.1.0 1" ] && ok "T-PATCH-h submit_patch_result applied -> 201 + relay_muses synced (1.1.0 1)" || bad "T-PATCH-h c=$c muse='$PM_MUSE_STATE' body=$(head -c 120 "$TMP_DIR/atp_res1")"

# Stale version_seq replay -> 409; invalid upgrade/downgrade semver -> 400
make_signed_patch "$PM_REC" 1 "1.2.0" "upgrade" "$TMP_DIR/pm_replay.json"
c=$(curl -s -m 20 -o "$TMP_DIR/atp_rep" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm_replay.json")
[ "$c" = "409" ] && ok "T-PATCH-i stale version_seq -> 409 version_seq_stale" || bad "T-PATCH-i got $c: $(head -c 150 "$TMP_DIR/atp_rep")"

make_signed_patch "$PM_REC" 2 "1.0.5" "upgrade" "$TMP_DIR/pm_badup.json"
c=$(curl -s -m 20 -o "$TMP_DIR/atp_bup" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm_badup.json")
[ "$c" = "400" ] && ok "T-PATCH-j1 upgrade with lower semver -> 400" || bad "T-PATCH-j1 got $c"

make_signed_patch "$PM_REC" 2 "1.2.0" "downgrade" "$TMP_DIR/pm_baddown.json"
c=$(curl -s -m 20 -o "$TMP_DIR/atp_bdn" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm_baddown.json")
[ "$c" = "400" ] && ok "T-PATCH-j2 downgrade with higher semver -> 400" || bad "T-PATCH-j2 got $c"

# Valid downgrade (seq 2 -> 1.0.5) & rollback (seq 3 -> 1.0.0)
make_signed_patch "$PM_REC" 2 "1.0.5" "downgrade" "$TMP_DIR/pm2_down.json"
c=$(curl -s -m 20 -o "$TMP_DIR/atp_sub2" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm2_down.json")
CL2=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}')
CL2_ID=$(echo "$CL2" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('id',''))")
CL2_CLAIM=$(echo "$CL2" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('claim_id',''))")
c2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch_result" \
  -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' \
  -d "{\"patch_id\":\"$CL2_ID\",\"claim_id\":\"$CL2_CLAIM\",\"status\":\"applied\",\"result\":{\"semver\":\"1.0.5\",\"patch_seq\":2}}")
[ "$c" = "201" ] && [ "$c2" = "201" ] && ok "T-PATCH-k1 downgrade patch submitted, claimed, applied" || bad "T-PATCH-k1 sub=$c res=$c2"

make_signed_patch "$PM_REC" 3 "1.0.0" "rollback" "$TMP_DIR/pm3_rb.json" "0" "1.0.0" '[{"type":"rollback","target_patch_seq":0,"target_semver":"1.0.0"}]'
c=$(curl -s -m 20 -o "$TMP_DIR/atp_sub3" -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm3_rb.json")
CL3=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}')
CL3_ID=$(echo "$CL3" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('id',''))")
CL3_CLAIM=$(echo "$CL3" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('claim_id',''))")
c2=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST "$BASE/functions/v1/submit_patch_result" \
  -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' \
  -d "{\"patch_id\":\"$CL3_ID\",\"claim_id\":\"$CL3_CLAIM\",\"status\":\"applied\",\"result\":{\"semver\":\"1.0.0\",\"patch_seq\":3}}")
PM_MUSE_RB=$(curl -s -m 20 "$BASE/rest/v1/relay_muses?select=relay_version,patch_seq&recipient=eq.$PM_REC" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
  | jqpy "import json,sys; r=json.load(sys.stdin)[0]; print(r.get('relay_version'), r.get('patch_seq'))")
[ "$c" = "201" ] && [ "$c2" = "201" ] && [ "$PM_MUSE_RB" = "1.0.0 3" ] && ok "T-PATCH-k2 rollback patch applied -> relay_muses (1.0.0 3)" || bad "T-PATCH-k2 sub=$c res=$c2 muse='$PM_MUSE_RB'"

# Expired pending row -> swept to failed on claim_patch
make_signed_patch "$PM_REC" 4 "1.0.1" "upgrade" "$TMP_DIR/pm4_exp.json"
PM4_EXP_ID=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm4_exp.json" \
  | jqpy "import json,sys; print(json.load(sys.stdin).get('id',''))")
curl -s -m 20 -X PATCH "$BASE/rest/v1/relay_patches?id=eq.$PM4_EXP_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' \
  -d '{"expires_at":"2020-01-01T00:00:00Z"}' > /dev/null
CL4=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}' | jqpy "import json,sys; print(json.load(sys.stdin).get('patch'))")
PM4_ST=$(curl -s -m 20 "$BASE/rest/v1/relay_patches?select=status&id=eq.$PM4_EXP_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(json.load(sys.stdin)[0]['status'])")
[ "$CL4" = "None" ] && [ "$PM4_ST" = "failed" ] && ok "T-PATCH-l expired pending swept to failed" || bad "T-PATCH-l cl=$CL4 status=$PM4_ST"

# Stale processing lease -> reclaimed up to 3 attempts, then failed at 3
make_signed_patch "$PM_REC" 5 "1.0.2" "upgrade" "$TMP_DIR/pm5_rec.json"
PM5_ID=$(curl -s -m 20 -X POST "$BASE/functions/v1/submit_patch" \
  -H "authorization: Bearer $JWT" -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H 'content-type: application/json' -d @"$TMP_DIR/pm5_rec.json" \
  | jqpy "import json,sys; print(json.load(sys.stdin).get('id',''))")
curl -s -m 20 -X PATCH "$BASE/rest/v1/relay_patches?id=eq.$PM5_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' \
  -d '{"status":"processing","claim_id":"11111111-1111-4111-8111-111111111111","claim_expires_at":"2020-01-01T00:00:00Z","attempts":1}' > /dev/null
CL5=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}')
CL5_ATT=$(echo "$CL5" | jqpy "import json,sys; p=(json.load(sys.stdin).get('patch') or {}); print(p.get('attempts',''))")
[ "$CL5_ATT" = "2" ] && ok "T-PATCH-m1 stale processing reclaimed (attempts=2)" || bad "T-PATCH-m1 cl=$CL5"
curl -s -m 20 -X PATCH "$BASE/rest/v1/relay_patches?id=eq.$PM5_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H 'content-type: application/json' \
  -d '{"status":"processing","claim_expires_at":"2020-01-01T00:00:00Z","attempts":3}' > /dev/null
CL5_END=$(curl -s -m 20 -X POST "$BASE/functions/v1/claim_patch" -H "x-patch-token: $PM_PATCH_TOKEN" -H 'content-type: application/json' -d '{}' | jqpy "import json,sys; print(json.load(sys.stdin).get('patch'))")
PM5_ST=$(curl -s -m 20 "$BASE/rest/v1/relay_patches?select=status&id=eq.$PM5_ID" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" | jqpy "import json,sys; print(json.load(sys.stdin)[0]['status'])")
[ "$CL5_END" = "None" ] && [ "$PM5_ST" = "failed" ] && ok "T-PATCH-m2 processing >=3 attempts failed" || bad "T-PATCH-m2 cl=$CL5_END status=$PM5_ST"

echo "== cleanup T-PATCH rows =="
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_patches?recipient=eq.$PM_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=eq.$PM_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
echo "== end T-PATCH =="

echo "== cleanup test rows =="
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_A" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_B" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
[ -n "${MSG_C:-}" ] && curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_C" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
[ -n "${MSG_T:-}" ] && curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_T" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
[ -n "${MSG_R:-}" ] && curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_R" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
[ -n "${MSG_D:-}" ] && curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?id=eq.$MSG_D" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" > /dev/null
# Final sweep: delete ANY leftover acceptance rows (Nyx daemon is LIVE and claims leftovers as real work).
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_messages?params->>prompt=like.%5BACCEPTANCE%5D*" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
curl -s -m 20 -X DELETE "$BASE/rest/v1/relay_muses?recipient=eq.$LG_REC" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" -H "Prefer: return=minimal" > /dev/null
LEFT=$(curl -s -m 20 "$BASE/rest/v1/relay_messages?select=id" -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY")
echo "relay_messages now: $LEFT"

echo "=============================="
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = "0" ]