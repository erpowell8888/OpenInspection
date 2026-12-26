#!/usr/bin/env bash
# Isolated CI-only feasibility probe. This is NEVER a production startup command.
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
  echo "This probe must run in an isolated GitHub Actions job with synthetic data." >&2
  exit 1
fi
name="oi-memory-probe-${GITHUB_RUN_ID}"
port=8789
cleanup() {
  if docker inspect "$name" >/dev/null 2>&1; then
    docker inspect --format 'Container memory limit: {{.HostConfig.Memory}}; exit: {{.State.ExitCode}}; OOM killed: {{.State.OOMKilled}}' "$name" || true
    docker rm -f "$name" >/dev/null || true
  fi
}
trap cleanup EXIT
start() {
  docker run --detach --name "$name" --init --memory=512m --memory-swap=512m --cpus=0.5 \
    --publish "127.0.0.1:$port:$port" --volume "$PWD:/app" --volume /etc/ssl/certs:/etc/ssl/certs:ro --workdir /app \
    --env WRANGLER_SEND_METRICS=false --env CI=true --env SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt node:24-trixie-slim \
    ./node_modules/.bin/wrangler dev --local -c build/server/wrangler.json --persist-to .wrangler/state \
    --ip 0.0.0.0 --port "$port" --var E2E_EMAIL_SINK:1 --var SETUP_CODE:000000 \
    --var DISABLE_RATE_LIMIT:1 --var APP_BASE_URL:http://127.0.0.1:8789 >/dev/null
  for attempt in $(seq 1 120); do
    if curl --silent --fail --max-time 2 "http://127.0.0.1:$port/status" >/dev/null; then return; fi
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
  assert.equal(response.status,expected);
  return response.json();
}
if(process.env.MODE==='seed'){
  const setup=await post('/api/auth/setup',{companyName:'Runtime Probe',adminName:'Synthetic Owner',...credentials,verificationCode:'000000'});
  await jsonOK(setup,200);
}
const login=await post('/api/auth/login',credentials);
assert.equal(login.status,200);
const token=login.headers.get('set-cookie')?.match(/__Host-inspector_token=([^;]+)/)?.[1];
assert.ok(token,'JWT login cookie missing');
const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
if(process.env.MODE==='seed'){
  const template=await jsonOK(await post('/api/inspections/templates',{name:'Runtime Probe Template',schema:{schemaVersion:2,sections:[{id:'s_general',title:'General',items:[{id:'roof',label:'Roof',type:'rich',ratingOptions:['Inspected','Repair'],tabs:{information:[],limitations:[],defects:[]}}]}]}},headers),201);
  const templateId=template.data.template.id;
  await jsonOK(await post('/api/inspections',{propertyAddress:'100 Synthetic Avenue, Example City',clientName:'Synthetic Client',clientEmail:'customer@example.invalid',templateId},headers),201);
}
const list=await jsonOK(await fetch(base+'/api/inspections',{headers}),200);
assert.ok(JSON.stringify(list).includes('100 Synthetic Avenue'),'Synthetic inspection missing after startup/restart');
console.log('Authenticated inspection data check passed: '+process.env.MODE);
NODE
  # Peak is for the whole container, not just the Node process. A read failure
  # is a failed measurement rather than a guessed memory result.
  docker exec "$name" cat /sys/fs/cgroup/memory.peak
}
start
check seed
docker stop --time 20 "$name" >/dev/null
[[ "$(docker inspect --format '{{.State.OOMKilled}}' "$name")" == "false" ]]
docker rm "$name" >/dev/null
start
check restart
echo 'PASS: isolated local simulator boots and preserves a synthetic inspection across a container replacement under 512 MiB.'
