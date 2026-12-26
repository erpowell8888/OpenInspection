#!/usr/bin/env bash
# Isolated CI-only feasibility probe. This is NEVER a production startup command.
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
  echo "This probe must run in an isolated GitHub Actions job with synthetic data." >&2
  exit 1
fi
name="oi-memory-probe-${GITHUB_RUN_ID}"
port=8789
mode="${1:-fresh}"
case "$mode" in fresh|steady) ;; *) echo "Invalid probe mode" >&2; exit 2;; esac
state=".wrangler/probe-$mode"
mkdir -p "$state"
cp -a .wrangler/state/. "$state/"
measure() {
  printf '%s: peak container bytes = ' "$1"
  docker exec "$name" cat /sys/fs/cgroup/memory.peak
  docker top "$name" -eo pid,rss,comm
}
cleanup() {
  local result=$?
  if docker inspect "$name" >/dev/null 2>&1; then
    docker inspect --format 'Container memory limit: {{.HostConfig.Memory}}; exit: {{.State.ExitCode}}; OOM killed: {{.State.OOMKilled}}' "$name" || true
    if (( result != 0 )); then
      docker logs --tail 45 "$name" >&2 || true
      measure "Failure" >&2 || true
    fi
    docker rm -f "$name" >/dev/null || true
  fi
}
trap cleanup EXIT
start() {
  local limit="$1" heap="$2"
  docker run --detach --name "$name" --init --memory="$limit" --memory-swap="$limit" --cpus=0.5 \
    --publish "127.0.0.1:$port:$port" --volume "$PWD:/app" --volume /etc/ssl/certs:/etc/ssl/certs:ro --workdir /app \
    --env NODE_OPTIONS="--max-old-space-size=$heap" --env MALLOC_ARENA_MAX=2 --env WRANGLER_SEND_METRICS=false --env CI=true --env SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt node:24-trixie-slim \
    ./node_modules/.bin/wrangler dev --local --no-bundle -c build/server/wrangler.json --persist-to "$state" \
    --ip 0.0.0.0 --port "$port" --var E2E_EMAIL_SINK:1 --var SETUP_CODE:000000 \
    --var DISABLE_RATE_LIMIT:1 --var APP_BASE_URL:http://127.0.0.1:8789 >/dev/null
  for attempt in $(seq 1 120); do
    if curl --silent --fail --max-time 2 "http://127.0.0.1:$port/status" >/dev/null; then measure "Startup ($limit)"; return; fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$name")" != "true" ]]; then break; fi
    sleep 1
  done
  docker logs "$name" 2>&1 | grep -Ei 'error|failed|exception|memory|workerd|killed|fatal|glibc|warning' | tail -80 >&2 || true
  docker logs --tail 20 "$name" >&2
  echo 'The memory-limited local runtime could not start.' >&2
  exit 1
}
check() {
  MODE="$1" node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
const base='http://127.0.0.1:8789';
const csrf='abc123abc123abc123abc123abc123ab';
const authHeaders={'Content-Type':'application/json','X-CSRF-Token':csrf,Cookie:'__Host-csrf_token='+csrf};
const credentials={email:'render-probe@example.invalid',password:'SyntheticProbe123!'};
const post=(path,body,headers=authHeaders)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
async function jsonOK(response, expected) {
  assert.equal(response.status,expected,`Unexpected HTTP status at ${response.url}`);
  return response.json();
}
if(process.env.MODE==='seed'){
  const setup=await post('/api/auth/setup',{companyName:'Runtime Probe',adminName:'Synthetic Owner',...credentials,verificationCode:'000000'});
  await jsonOK(setup,200);
  console.log("Synthetic workspace setup passed.");
}
const login=await post('/api/auth/login',credentials);
assert.equal(login.status,200);
const token=login.headers.get('set-cookie')?.match(/__Host-inspector_token=([^;]+)/)?.[1];
assert.ok(token,'JWT login cookie missing');
const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
{
  const address=process.env.MODE==='seed'?'100 Synthetic Avenue':'101 Synthetic Avenue';
  const template=await jsonOK(await post('/api/inspections/templates',{name:'Runtime Probe Template '+process.env.MODE,schema:{schemaVersion:2,sections:[{id:'s_general',title:'General',items:[{id:'roof',label:'Roof',type:'rich',ratingOptions:['Inspected','Repair'],tabs:{information:[],limitations:[],defects:[]}}]}]}},headers),201);
  const templateId=template.data.template.id;
  await jsonOK(await post('/api/inspections',{propertyAddress:address+', Example City',clientName:'Synthetic Client',clientEmail:'customer@example.invalid',templateId},headers),201);
}
const list=await jsonOK(await fetch(base+'/api/inspections',{headers}),200);
assert.ok(JSON.stringify(list).includes('100 Synthetic Avenue'),'Synthetic inspection missing after startup/restart');
if(process.env.MODE==='restart') assert.ok(JSON.stringify(list).includes('101 Synthetic Avenue'),'New synthetic inspection missing');
console.log('Authenticated inspection data check passed: '+process.env.MODE);
NODE
  measure "After $1"
  [[ "$(docker inspect --format '{{.State.OOMKilled}}' "$name")" == "false" ]]
}
stop() {
  docker stop --time 20 "$name" >/dev/null
  [[ "$(docker inspect --format '{{.State.OOMKilled}}' "$name")" == "false" ]]
  docker rm "$name" >/dev/null
}
if [[ "$mode" == "fresh" ]]; then
  start 512m 192
else
  # Diagnostic control only: provisioning on the CI runner, not the hosting plan.
  start 2g 512
fi
check seed
stop
start 512m 192
check restart
stop
echo "PASS ($mode): local simulator persisted and created synthetic inspection data under the tested limits."
