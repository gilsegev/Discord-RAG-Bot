// Runs the real node code for a failed keep-alive signal: core workflow -> alert row -> Discord text.
const fs=require('fs'),assert=require('assert');
const L=f=>JSON.parse(fs.readFileSync('workflows/n8n/'+f,'utf8'));
const c=L('rag-core-execution-phase-8.json'),al=L('rag-incremental-operator-alerts-phase-9c5.json');
const J=(w,n)=>w.nodes.find(x=>x.name===n).parameters.jsCode;
function core(reply){ // walks the real connections from Release Execution Lease
  const out={'Return RAG Core Result':{final_status:'answered',discord_response_text:'hi',transaction_id:'t1',core_execution_id:'99'},
   'Release Execution Lease':{released_at:'now'},'Acquire Execution Lease':{lease_id:'L'}};
  if(reply)out['Check Rerank Reply']=reply;
  const items=n=>{if(!(n in out))throw Error('not executed '+n);return[{json:out[n]}]};
  let cur='Release Execution Lease',path=[cur];
  for(;;){const next=c.connections[cur]?.main;if(!next)break;
    let b=0;if(cur==='Keep-Alive Failed?'){out[cur]=out['Prepare Keep-Alive Alert'];b=Boolean(out[cur].alert_row_b64)?0:1}
    cur=next[b][0].node;path.push(cur);
    if(cur==='Queue Keep-Alive Alert')out[cur]={alert_id:1};
    else if(cur!=='Keep-Alive Failed?')out[cur]=new Function('$items','$json',J(c,cur))(items,{})[0].json;}
  const b=out['Prepare Keep-Alive Alert'].alert_row_b64;
  return{path,final:out[cur],row:b?JSON.parse(Buffer.from(b,'base64').toString()):null,raw:b};
}
const f=e=>({statusCode:200,body:{results:[],keep_alive_failure:{service:'reranker',error:e,failed_at:'2026-12-25T23:00:00.123456+00:00'}}});
const bad=core(f("URLError: d\u00e9j\u00e0 'x' \"y\" \ud83d\ude00 @everyone")),ok=core({statusCode:200,body:{results:[]}}),none=core(null),down=core({error:{message:'refused'}});
assert.deepEqual(bad.path.slice(1),['Prepare Keep-Alive Alert','Keep-Alive Failed?','Queue Keep-Alive Alert','Return Released RAG Core Result']);
assert.equal(bad.row.severity,'info');
for(const r of[ok,none,down]){assert(!r.row);assert(!r.path.includes('Queue Keep-Alive Alert'));assert.deepEqual(r.final,bad.final)}
assert.equal(bad.row.alert_payload.error,"URLError: d\u00e9j\u00e0 'x' \"y\" \ud83d\ude00 @everyone");
const fmt=(w,rows)=>new Function('$input','$env',J(w,'Prepare Alert Delivery'))({all:()=>rows.map(json=>({json}))},{INCREMENTAL_ALERT_WEBHOOK_URL:'x'}).map(x=>x.json.content);
const emb=JSON.parse(JSON.stringify(bad.row));emb.alert_payload.service='embedder';
const lines=fmt(al,[bad.row,emb]);
assert(lines[0].startsWith('[INFO] Keep-alive for reranker has failed. Minor inconvenience, not a showstopper.'));
assert(lines[1].startsWith('[INFO] Keep-alive for embedder has failed.'));
assert(!lines[0].includes('@everyone'));
assert.equal(fmt(al,[{severity:'critical',alert_code:'incremental_run_abandoned',attempt_id:'a',alert_payload:{}}])[0],'[CRITICAL] Incremental ingestion incremental_run_abandoned (attempt a)');
const names=new Set(c.nodes.map(n=>n.name)),ids=new Set(c.nodes.map(n=>n.id));assert(names.size===c.nodes.length&&ids.size===c.nodes.length);
for(const v of Object.values(c.connections))for(const o of v.main)for(const e of o||[])assert(names.has(e.node));
console.log('keep-alive alert ok');
