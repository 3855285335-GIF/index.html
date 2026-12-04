// @ts-nocheck -- 使用纯 JavaScript，以便运行同一份代码的隔离测试。
// 用户请求入口。部署此函数时一并打包 ../_shared 中的依赖，关闭网关旧版 JWT 校验。
// 此入口自行校验用户身份与会话，数据库决定哪些订阅可以接收通知。
import { makePushTransport } from '../_shared/web-push.ts';
import { deliverClaim } from '../_shared/message-delivery.ts';
export { b64uEnc, b64uDec, encryptPayload, makeVapidKeys, vapidAuth } from '../_shared/web-push.ts';

function cors(req) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': req.headers.get('access-control-request-headers') || 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400'
  };
}

export function makeHandler(env, fx) {
  fx = fx || fetch;
  const transport = makePushTransport(env, fx);
  const { base, secretKey, publicKey, rpc, getKeys, sendOne } = transport;
  async function userId(req) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(req.headers.get('authorization') || '');
    const tok = match?.[1], key = publicKey();
    if (!tok || tok.split('.').length !== 3 || !key) return null;
    const headers = { apikey: key, Authorization: 'Bearer ' + tok };
    const r = await fx(base() + '/auth/v1/user', { headers });
    if (!r.ok) return null;
    const u = await r.json().catch(() => null);
    if (!u?.id) return null;
    const alive = await fx(base() + '/rest/v1/rpc/session_alive', { method: 'POST', headers });
    return alive.ok && await alive.json() === true ? u.id : null;
  }
  return async function handle(req) {
    const H = Object.assign({ 'Content-Type': 'application/json' }, cors(req));
    const out = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: H });
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
    if (req.method !== 'POST') return out({ error: 'POST only' }, 405);
    try {
      if (!base() || !secretKey()) return out({ error: 'no-env' }, 500);
      const body = await req.json().catch(() => ({})) || {};
      if (body.op === 'key') { const k = await getKeys(); return out({ pub: k.pub, v: 1 }); }
      if (body.op !== 'push') return out({ error: 'op' }, 400);
      const uid = await userId(req);
      if (!uid) return out({ error: 'auth' }, 401);
      const s = v => (v == null || v === '' ? null : String(v).slice(0, 100));
      const args = { p_uid: uid, p_kind: String(body.kind || ''), p_ref: s(body.ref), p_to: s(body.to) };
      if (args.p_kind === 'msg' || args.p_kind === 'gmsg') {
        let claim;
        try {
          claim = await rpc('chatter_push_claim', args);
        } catch (err) {
          // 先更新 Edge、后安装数据库迁移的窗口仍使用原发送流程。
          if (!err.missingFunction) throw err;
          claim = { managed: false };
        }
        if (claim?.managed !== false) return out(await deliverClaim(transport, claim));
      }
      const job = await rpc('push_job', args);
      if (!job || job.skip || !Array.isArray(job.subs)) return out({ ok: true, skip: (job && job.skip) || 'none' });
      const k = await getKeys();
      const codes = await Promise.all(job.subs.map(x => sendOne(x, job, k)));
      const gone = job.subs.filter((_x, i) => codes[i] === 404 || codes[i] === 410).map(x => x.endpoint);
      if (gone.length) await rpc('push_gone', { p_endpoints: gone }).catch(() => {});
      return out({ ok: true, sent: codes.filter(c => c >= 200 && c < 300).length, codes, gone: gone.length });
    } catch (e) {
      console.error('chatter-push request failed', e instanceof Error ? e.name : 'Error');
      return out({ error: 'server' }, 500);
    }
  };
}

if (typeof Deno !== 'undefined' && Deno.serve && !Deno.env.get('CHATTER_PUSH_TEST')) Deno.serve(makeHandler(k => Deno.env.get(k)));
