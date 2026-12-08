import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {runBackendSecMatrix} from './sec-backend-matrix-runner.mjs';
async function run(mode){
 let count=0; const seen=[];
 const server=http.createServer((req,res)=>{req.resume();req.on('end',()=>{
   const u=req.url, a=req.headers.authorization==='Bearer tokA';
   seen.push([req.method,u]); let status=200, data={};
   if(u==='/auth/v1/user') data={id:a?'uid-a':'uid-b'};
   else if(u.startsWith('/rest/v1/profiles')&&req.method==='GET') {
     const isA=u.includes('eq.alice');
     data=[{id:isA?'uid-a':'uid-b',account_id:isA?'alice':'bob',nickname:isA?'Alice':'Bob'}];
     if(mode==='missing_profile_id') delete data[0].id;
     if(mode==='wrong_account_mapping') data[0].account_id='not-the-requested-account';
   } else if(u.startsWith('/rest/v1/profiles')&&req.method==='PATCH') {count++; data=[];}
   else if(u.startsWith('/rest/v1/messages')) data=[];
   else if(u.includes('/storage/')) {status=a?200:403; data=a?'fixture':{error:'denied'};}
   else if(u.includes('/rpc/')) {status=404;data={code:'PGRST202'};}
   else status=404;
   res.statusCode=status;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data));
 });});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const host=`127.0.0.1:${server.address().port}`;
 try {const result=await runBackendSecMatrix({url:`http://${host}`,allowedHost:host,anonKey:'anon',tokenA:'tokA',tokenB:'tokB',accA:'alice',accB:'bob'});return {result,count,seen};}
 finally {server.closeAllConnections();await new Promise(r=>server.close(r));}
}
for (const mode of ['missing_profile_id','wrong_account_mapping']) test(mode+' must fail before a write',async()=>{let result;try{result=await run(mode);}catch(e){assert.equal(e.code,'ACCOUNT_MAPPING_MISMATCH');return;} assert.fail(`incorrectly passed: ok=${result.result.ok}, PATCH count=${result.count}`);});
test('anonymous-message probe must positively establish a private fixture exists before claiming isolation',async()=>{const r=await run('empty_messages'); const positive=r.seen.some(([m,u])=>u.startsWith('/rest/v1/messages')&&u.includes('eq.'));assert.ok(!r.result.checked.includes('anon-messages-isolation')||positive,'claimed isolation with only an anonymous empty-list response; no positive fixture check');});
