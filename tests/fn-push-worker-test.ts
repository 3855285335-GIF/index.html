import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';

Deno.env.set('CHATTER_PUSH_TEST', '1');
const { makeWorker } = await import('../supabase/functions/chatter-push-worker/index.ts');
const { makeHandler, makeVapidKeys } = await import('../supabase/functions/chatter-push/index.ts');
const base = 'https://project.test';
const token = '8'.repeat(64), uid = crypto.randomUUID(), ref = crypto.randomUUID(), lease = crypto.randomUUID();
const config: Record<string, string> = {
  SUPABASE_URL: base, SUPABASE_PUBLISHABLE_KEYS: '{"default":"public-test"}',
  SUPABASE_SECRET_KEYS: '{"default":"service-test"}',
};
const vapid = await makeVapidKeys();
const receiver = createECDH('prime256v1');
const pub = receiver.generateKeys(), auth = randomBytes(16);
function decrypt(encoded: Uint8Array) {
  const bytes = Buffer.from(encoded), asPub = bytes.subarray(21, 21 + bytes[20]);
  const ikm = hkdfSync('sha256', receiver.computeSecret(asPub), auth,
    Buffer.concat([Buffer.from('WebPush: info\0'), pub, asPub]), 32);
  const salt = bytes.subarray(0, 16);
  const cek = hkdfSync('sha256', Buffer.from(ikm), salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', Buffer.from(ikm), salt, 'Content-Encoding: nonce\0', 12);
  const dec = createDecipheriv('aes-128-gcm', Buffer.from(cek), Buffer.from(nonce));
  dec.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([dec.update(bytes.subarray(21 + asPub.length, -16)), dec.final()]);
  assert.equal(plain.at(-1), 2);
  return JSON.parse(plain.subarray(0, -1).toString());
}
const sub = (i: number, preview = true) => ({
  id: i.toString(16).padStart(64, '0'), deliveryId: (i + 100).toString(16).padStart(64, '0'),
  endpoint: 'https://fcm.googleapis.com/send/' + i,
  preview, auth: auth.toString('base64url'), p256dh: pub.toString('base64url'),
});
const job = {
  kind: 'gmsg', from: 'alice', tag: 'g:example', url: './#g=example', badge: 3, ttl: 86400,
  title: '游戏小组', body: 'alice：明天见', hidden: 'alice 发来一条群消息',
  subs: [sub(1), sub(2, false), sub(3), sub(4), sub(5), sub(6), sub(7),
    { ...sub(8), endpoint: 'https://invalid.test/send' }, { ...sub(9), p256dh: '' }],
};
type ClaimArgs = Record<string, unknown>;
let nextClaim: unknown = { managed: true, jobs: [{ ref, lease, job }] };
let claimError: Response | null = null, finishError = false, allowed = true, legacy = 0;
const claims: ClaimArgs[] = [], finishes: ClaimArgs[] = [], requests: string[] = [];
const provider: { device: number; content: ReturnType<typeof decrypt>; topic: string }[] = [];
const codes = [201, 202, 404, 410, 429, 503, -1];
const fx: typeof fetch = async (input, init) => {
  const url = new URL(String(input)), headers = new Headers(init?.headers);
  requests.push(url.pathname);
  if (url.host === 'fcm.googleapis.com') {
    assert.equal(init?.redirect, 'error');
    assert.match(headers.get('Authorization')!, /^vapid t=/);
    assert.equal(headers.get('Content-Encoding'), 'aes128gcm');
    assert.equal(headers.has('apikey'), false);
    assert.equal(headers.has('x-chatter-push-worker'), false);
    assert.equal(headers.get('authorization')!.includes('service-test'), false);
    const device = Number(url.pathname.split('/').pop()), topic = headers.get('topic')!;
    assert.equal(topic.length, 32);
    const content = decrypt(init?.body as Uint8Array);
    assert.deepEqual(Object.keys(content).sort(),
      ['badge', 'body', 'deliveryId', 'from', 'kind', 'tag', 'title', 'ts', 'url']);
    provider.push({ device, content, topic });
    if (codes[device - 1] < 0) throw new Error('provider accepted but response was lost');
    return new Response(null, { status: codes[device - 1] });
  }
  assert.equal(url.origin, base);
  if (url.pathname === '/auth/v1/user' || url.pathname.endsWith('/session_alive')) {
    assert.equal(headers.get('apikey'), 'public-test');
    assert.equal(headers.get('Authorization'), 'Bearer login.test.token');
    return Response.json(url.pathname === '/auth/v1/user' ? { id: uid } : true);
  }
  assert.equal(headers.get('apikey'), 'service-test');
  assert.equal(headers.has('Authorization'), false);
  const args = JSON.parse(String(init?.body));
  switch (url.pathname.split('/').pop()) {
    case 'chatter_push_authorize': {
      const ok = args.p_token === token && allowed;
      if (ok) allowed = false;
      return Response.json(ok);
    }
    case 'chatter_push_claim':
      claims.push(args);
      return claimError?.clone() || Response.json(nextClaim);
    case 'push_vapid': return Response.json(vapid);
    case 'chatter_push_finish':
      finishes.push(args);
      if (finishError) throw new Error('DB acknowledgment lost');
      return Response.json(true);
    case 'push_job': legacy++; return Response.json({ skip: 'friend' });
    default: throw new Error('Unexpected test request: ' + url.pathname);
  }
};
const worker = makeWorker(k => config[k], fx);
const client = makeHandler((k: string) => config[k], fx);
const drain = (ticket?: string, body: unknown = { op: 'drain' }) => worker(new Request(base, {
  method: 'POST', headers: ticket ? { 'x-chatter-push-worker': ticket } : {}, body: JSON.stringify(body),
}));
const push = (kind: string) => client(new Request(base, {
  method: 'POST', headers: { Authorization: 'Bearer login.test.token' },
  body: JSON.stringify({ op: 'push', kind, ref, to: 'g:example', uid: 'forged', subs: job.subs }),
}));

assert.equal((await drain()).status, 401);
assert.equal((await drain('bad')).status, 401);
assert.equal((await drain(token, { op: 'push' })).status, 400);
assert.equal((await worker(new Request(base))).status, 405);
assert.equal(requests.length, 0);
assert.equal((await drain('f'.repeat(64))).status, 401);
assert.equal(claims.length, 0);

// 模拟发送者已关闭 App，调度器只有票据，消息、地址和接收设置只能从数据库取。
assert.deepEqual(await (await drain(token, { op: 'drain', ref: 'forged', subs: [] })).json(), { ok: true, sent: 2, gone: 2 });
assert.deepEqual(claims, [{}]);
assert.equal((await drain(token)).status, 401);
assert.equal(claims.length, 1);
assert.deepEqual(finishes[0], { p_ref: ref, p_lease: lease, p_done: [1, 2, 3, 4, 8, 9].map(i => sub(i).id), p_gone: [3, 4].map(i => sub(i).id) });
assert.equal(legacy, 0);
assert.equal(provider.length, 7);
const first = provider.find(x => x.device === 1)!.content;
assert.deepEqual([first.title, first.body, first.tag, first.url, first.kind, first.from, first.badge],
  [job.title, job.body, job.tag, job.url, job.kind, job.from, job.badge]);
assert.equal(provider.find(x => x.device === 2)!.content.body, job.hidden);
assert.equal(new Set(provider.map(x => x.content.deliveryId)).size, 7);
assert.match(first.deliveryId, /^[0-9a-f]{64}$/);

// 推送服务已接收但回包丢失；同端点由前台快速路径再试，载荷 ID 和 provider Topic 均稳定。
nextClaim = { managed: true, jobs: [{ ref, lease, job: { ...job, subs: [sub(7)] } }] };
codes[6] = 201;
const group = await (await push('gmsg')).json();
assert.deepEqual(group, { ok: true, codes: [201], sent: 1, gone: 0 });
assert.deepEqual(claims.at(-1), { p_uid: uid, p_kind: 'gmsg', p_ref: ref, p_to: 'g:example' });
const repeated = provider.filter(x => x.device === 7);
assert.equal(repeated[0].topic, repeated[1].topic);
assert.equal(repeated[0].content.deliveryId, repeated[1].content.deliveryId);
const changed = { ...sub(1), deliveryId: sub(7).deliveryId };
nextClaim = { managed: true, jobs: [{ ref, lease, job: { ...job, subs: [changed] } }] };
allowed = true;
assert.equal((await drain(token)).status, 200);
assert.equal(provider.at(-1)!.content.deliveryId, repeated[0].content.deliveryId);
assert.equal(provider.at(-1)!.topic, repeated[0].topic);
assert.deepEqual(finishes.at(-1)!.p_done, [changed.id]);

// 成功回执本身丢失也不能转去旧发送通道。已读、静音、忙碌或已完成均使用数据库结果。
finishError = true;
assert.equal((await push('msg')).status, 500);
finishError = false;
assert.equal(legacy, 0);
for (const skip of ['read', 'muted', 'queued', 'done']) {
  nextClaim = { managed: true, jobs: [], skip };
  const before: number = provider.length;
  assert.deepEqual(await (await push('msg')).json(), { ok: true, skip });
  assert.equal(provider.length, before);
}
for (const err of [
  Response.json({ code: '42501' }, { status: 403 }), Response.json({ code: 'OTHER' }, { status: 404 }),
  Response.json({ code: 'PGRST202' }, { status: 503 }),
  Response.json({ code: '42883', message: 'function public.unrelated() does not exist' }, { status: 404 }),
]) {
  claimError = err;
  assert.equal((await push('msg')).status, 500);
  assert.equal(legacy, 0);
}
claimError = null;
nextClaim = null;
assert.equal((await push('msg')).status, 500);
assert.equal(legacy, 0);
nextClaim = { managed: false };
assert.equal((await (await push('msg')).json()).skip, 'friend');
assert.equal(legacy, 1);
claimError = Response.json({ code: '42883', message: 'function public.chatter_push_claim(uuid, text, text, text) does not exist' }, { status: 404 });
assert.equal((await (await push('msg')).json()).skip, 'friend');
assert.equal(legacy, 2);
claimError = null;
const keyReply = await client(new Request(base, { method: 'POST', body: JSON.stringify({ op: 'key' }) }));
assert.deepEqual(await keyReply.json(), { pub: vapid.pub, v: 1 });
const beforeLegacy = claims.length;
for (const kind of ['call', 'miss', 'req', 'test', 'edit', 'ginv']) assert.equal((await (await push(kind)).json()).skip, 'friend');
assert.equal(claims.length, beforeLegacy);

console.log('✅ 后台独立唤醒与一次性鉴权、推送加密与预览、逐端点回执、永久失效、回包丢失与重试、旧客户端兼容');
