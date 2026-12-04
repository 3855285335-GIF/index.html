// 后台消息补推入口。数据库调度器签发一次性凭据，任务只能来自数据库中的已提交消息。
import { makePushTransport } from '../_shared/web-push.ts';
import { deliverClaim } from '../_shared/message-delivery.ts';

export function makeWorker(env: (key: string) => string | undefined, fx = fetch) {
  const transport = makePushTransport(env, fx);
  return async (req: Request) => {
    if (req.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405 });
    const token = req.headers.get('x-chatter-push-worker') || '';
    if (!/^[0-9a-f]{64}$/.test(token)) return Response.json({ error: 'auth' }, { status: 401 });
    try {
      const body = await req.json().catch(() => null);
      if (body?.op !== 'drain') return Response.json({ error: 'op' }, { status: 400 });
      if (await transport.rpc('chatter_push_authorize', { p_token: token }) !== true) {
        return Response.json({ error: 'auth' }, { status: 401 });
      }
      const claim = await transport.rpc('chatter_push_claim', {});
      const result = await deliverClaim(transport, claim);
      return Response.json({ ok: true, sent: result.sent || 0, gone: result.gone || 0 });
    } catch (err) {
      console.error('chatter-push-worker request failed', err instanceof Error ? err.name : 'Error');
      return Response.json({ error: 'server' }, { status: 503 });
    }
  };
}

if (typeof Deno !== 'undefined' && !Deno.env.get('CHATTER_PUSH_TEST')) Deno.serve(makeWorker(k => Deno.env.get(k)));
