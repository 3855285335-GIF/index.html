import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.ok(process.argv[2], 'Usage: node real-function-tests.mjs /path/to/web-candidate/app.js');
const src=fs.readFileSync(process.argv[2],'utf8');
function take(a,b){const i=src.indexOf(a),j=src.indexOf(b,i+a.length);assert.ok(i>=0&&j>i);return src.slice(i,j);}
const calls=[];
const S={me:null};
const native={sendWebReady:async a=>{calls.push(['ready',a]);return {ok:true}},notifyLocal:async o=>{calls.push(['note',o]);return {ok:true}},isAndroidNative:()=>true,requestNotificationPermission:async()=>{calls.push(['permission']);return {ok:true}}};
const ctx={S,window:{__chatterNativeApi:native},GRP:{list:[]},LS:{get:()=>[]},convsHydrated:false,loadHidden(){},loadOutQueue(){},paintMeBgPreview(){},notePerm:()=> 'default',pushOn:()=>false,hideMsgPreview:()=>false,openChatWith:a=>calls.push(['chat',a]),openConv:(a,b)=>calls.push(['conv',a,b]),pushWhy:()=>'',toast:x=>calls.push(['toast',String(x)]),paintPush(){},accountGeneration:1,PUSH:{busy:false},logErr:()=>{},pushSubscribe:()=>calls.push(['websubscribe'])};
vm.createContext(ctx);
vm.runInContext(take('function hydrate(c) {','function cacheList(')+take('async function localNote(','async function closeNotes(')+take('window.__chatterOpenConvById = function (','window.__chatterHandleNativeBack = function (')+take('function pushEnableClick() {','async function pushDisable('),ctx);
const outcomes=[];
async function test(name,fn){try{await fn();outcomes.push({name,pass:true})}catch(e){outcomes.push({name,pass:false,message:e.message})}}
await test('hydrate actual source, fresh real-shaped profile sends readiness',async()=>{calls.length=0;ctx.hydrate({me:{account_id:'review_alice'}});assert.deepEqual(calls,[['ready','review_alice']]);});
await test('localNote actual source routes real-shaped profile to native',async()=>{calls.length=0;await ctx.localNote('A','test','m:review_bob','./#c=review_bob',false,false);assert.equal(calls.filter(x=>x[0]==='note').length,1);});
await test('actual native open handler accepts matching real-shaped profile',async()=>{calls.length=0;assert.equal(ctx.window.__chatterOpenConvById('m:review_bob','review_alice'),true);});
await test('actual permission handler calls native permission when web Notification absent',async()=>{calls.length=0;ctx.pushEnableClick();await new Promise(r=>setTimeout(r,0));assert.equal(calls.filter(x=>x[0]==='permission').length,1);});
console.log(JSON.stringify({scope:'exact target function bodies; surrounding dependencies mocked, not full app/browser/Android test',outcomes},null,2));if(outcomes.some(x=>!x.pass))process.exitCode=1;
