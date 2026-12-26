#!/usr/bin/env bash
# Diagnostic only. The Worker is accessible exclusively on loopback and is
# stopped before the public status-only service is launched.
set -euo pipefail
[[ "${RENDER_SMOKE_ONLY:-}" == "1" ]] || { echo 'Explicit synthetic smoke-test opt-in required'; exit 1; }
mode="${1:-}"
case "$mode" in seed|restart) ;; *) exit 2;; esac
[[ -f .dev.vars && -d .wrangler/state ]] || { echo 'Synthetic state was not prepared'; exit 1; }
export WRANGLER_SEND_METRICS=false CI=true MALLOC_ARENA_MAX=2
heap=192
[[ "$mode" != seed ]] || heap=512
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill -TERM -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 143' TERM INT
# Keep the simulator and its dev-only bindings off the public server.
NODE_OPTIONS="--max-old-space-size=$heap" setsid ./node_modules/.bin/wrangler dev --local --no-bundle \
  -c build/server/wrangler.json --persist-to .wrangler/state --ip 127.0.0.1 --port 8789 \
  --var E2E_EMAIL_SINK:1 --var SETUP_CODE:000000 --var DISABLE_RATE_LIMIT:1 \
  --var APP_BASE_URL:http://127.0.0.1:8789 &
pid=$!
ready=0
for attempt in $(seq 1 240); do
  if curl --silent --fail --max-time 2 http://127.0.0.1:8789/status >/dev/null; then ready=1; break; fi
  kill -0 "$pid" 2>/dev/null || { echo 'Simulator exited before readiness'; exit 1; }
  sleep 1
done
[[ "$ready" == 1 ]] || { echo 'Simulator readiness timed out'; exit 1; }
MODE="$mode" node --input-type=module <<'NODE'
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
peak=unknown
if [[ -r /sys/fs/cgroup/memory.peak ]]; then peak=$(cat /sys/fs/cgroup/memory.peak); fi
if [[ -r /sys/fs/cgroup/memory/memory.max_usage_in_bytes ]]; then peak=$(cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes); fi
echo "$mode diagnostic passed; cgroup peak bytes: $peak"
cleanup
pid=
trap - EXIT TERM INT
# The build stage seeds only an ephemeral artifact. At runtime, the sole public
# endpoint reports the outcome of the local tests, without exposing app routes.
if [[ "$mode" == "restart" ]]; then
  export SMOKE_PEAK_BYTES="$peak"
  exec node --input-type=module -e '
    import {createServer} from "node:http";
    const result=JSON.stringify({status:"passed",scope:"synthetic runtime smoke test only",checks:["local startup","authenticated login","prior synthetic inspection read","new synthetic inspection created"],cgroupPeakBytes:process.env.SMOKE_PEAK_BYTES});
    createServer((req,res)=>{
      if(req.method!=="GET"||!["/","/healthz"].includes(req.url)){res.writeHead(404);res.end();return;}
      res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(result);
    }).listen(Number(process.env.PORT||10000),"0.0.0.0");
  '
fi
