import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
if (!process.env.EDGE_SOURCE) throw new Error('Specify EDGE_SOURCE, a local isolated copy of the original or candidate Edge source');
const src=readFileSync(process.env.EDGE_SOURCE,'utf8');
const {checkRateLimit,resetRateLimitForTest,handleSignRequest}=await import('data:text/javascript;base64,'+Buffer.from(src).toString('base64'));
test('capacity hard bound preserves active account counters and releases expired slots',()=>{
  resetRateLimitForTest();
  for(let i=0;i<2000;i++) assert.equal(checkRateLimit('actor_'+i,1000),true);
  for(let i=2000;i<5000;i++) assert.equal(checkRateLimit('actor_'+i,1000),false);
  for(let i=0;i<44;i++) assert.equal(checkRateLimit('actor_0',1000),true);
  assert.equal(checkRateLimit('actor_0',1000),false);
  assert.equal(checkRateLimit('fresh',61001),true);
});
test('upstream deadline includes slow response body',async()=>{
  resetRateLimitForTest();
  const r=await handleSignRequest(new Request('http://local/sign',{method:'POST',headers:{authorization:'Bearer mock'},body:JSON.stringify({paths:['alice/a.jpg']})}),{
    sbUrl:'http://local',svcKey:'fake',anonKey:'fake',timeoutMs:10,
    fetchImpl:async(url)=>{
      if(url.endsWith('/auth/v1/user'))return new Response(new ReadableStream({start(c){setTimeout(()=>{c.enqueue(new TextEncoder().encode('{"id":"fake-user"}'));c.close()},80)}}));
      if(url.endsWith('/session_alive'))return Response.json(true);
      if(url.endsWith('/my_acc'))return Response.json('alice');
      return Response.json(false);
    }
  });
  assert.equal(r.status,504);
});
