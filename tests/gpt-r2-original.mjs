// Run against an extracted candidate: node --test chatter-multitrack-r2-sec-independent.mjs
// SEC_RUNNER can point to the candidate runner. All HTTP requests stay on loopback.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
const file=resolve(process.env.SEC_RUNNER || 'sec/sec-backend-matrix-runner.mjs');
// Prevent candidate CLI from initiating a real staging request when imported.
delete process.env.STAGING_SUPABASE_URL;
const {runBackendSecMatrix,validateStagingTarget}=await import(pathToFileURL(file).href);
async function withMock(opts, fn) {
  let reads=0;
  const s=http.createServer((req,res)=>{req.resume();req.on('end',()=>{
    const u=req.url;let status=200,body={};
    if(u.startsWith('/rest/v1/profiles')) {
      if(req.method==='GET') body=[{account_id:'alice',nickname:'original'}];
      else {status=opts.patchStatus??200;body=status===200?[]:{error:'server error'};}
    } else if(u.startsWith('/rest/v1/messages')) {status=opts.messagesStatus??401;body={error:'error'};}
    else if(u.includes('/storage/')) {
      if(u.includes('/authenticated/') && (opts.sameToken?++reads===1:req.headers.authorization==='Bearer A')) body='known';
      else status=403;
    } else if(u.includes('/rpc/')) status=opts.rpcStatus??404;
    res.statusCode=status;res.end(JSON.stringify(body));
  });});
  await new Promise(r=>s.listen(0,'127.0.0.1',r));
  const url=`http://127.0.0.1:${s.address().port}`;
  try {await fn({url,allowedHost:opts.noHost?'':new URL(url).host,anonKey:'anon',tokenA:'A',tokenB:opts.sameToken?'A':'B',accA:'alice',accB:'bob'});}
  finally {await new Promise(r=>s.close(r));}
}
for(const [name,opts] of [
 ['server errors must not count as authorization success',{patchStatus:500,messagesStatus:500,rpcStatus:500}],
 ['204 destructive RPC must not be accepted as denial',{rpcStatus:204}],
 ['missing staging allowlist must fail closed',{noHost:true}],
 ['identical A/B tokens with distinct claimed IDs must be rejected',{sameToken:true}],
]) test(name,async()=>withMock(opts,async args=>assert.rejects(()=>runBackendSecMatrix(args))));
test('production host normalization must reject uppercase alias without making any network request',()=>assert.throws(()=>validateStagingTarget('https://UAOIQBXPTNBRVKZJWGUC.supabase.co','UAOIQBXPTNBRVKZJWGUC.supabase.co')));
test('missing staging configuration must not exit successfully',()=>{const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('STAGING_')));const result=spawnSync(process.execPath,[file],{env,encoding:'utf8'});assert.equal(result.error,undefined);assert.notEqual(result.status,0);});
