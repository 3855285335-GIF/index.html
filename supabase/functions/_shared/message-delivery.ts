import type { makePushTransport } from './web-push.ts';

type Transport = ReturnType<typeof makePushTransport>;
type Subscription = { id: string; deliveryId: string; endpoint: string; p256dh: string; auth: string; preview: boolean };
type ClaimRow = { ref: string; lease: string; job: { subs: Subscription[] } };
type Claim = { managed: boolean; jobs: ClaimRow[]; skip?: string };

export async function deliverClaim(transport: Transport, claim: Claim) {
  if (claim?.managed !== true || !Array.isArray(claim.jobs)) throw new Error('Invalid push claim');
  if (!claim.jobs.length) return { ok: true, skip: claim.skip || 'queued' };
  const keys = await transport.getKeys();
  // 即使一条消息结算失败，也应等到其余消息各自完成结算之后再结束请求。
  const result = await Promise.allSettled(claim.jobs.map(async ({ ref, lease, job }) => {
    // 回执用设备 id。通知用数据库针对消息与收件账号生成的 deliveryId，订阅轮换后仍可去重。
    if (!ref || !lease || !job.subs.every(sub => /^[a-f0-9]{64}$/.test(sub.deliveryId) && /^[a-f0-9]{64}$/.test(sub.id))) {
      throw new Error('Incomplete delivery identity');
    }
    const codes = await Promise.all(job.subs.map(sub => transport.sendOne(sub, job, keys, sub.deliveryId)));
    const done: string[] = [], gone: string[] = [];
    for (const [i, status] of codes.entries()) {
      const expired = status === 404 || status === 410;
      if (expired) gone.push(job.subs[i].id);
      if (expired || status === 0 || (status >= 200 && status < 300)) done.push(job.subs[i].id);
    }
    // 超时、限流、服务端出错或回包丢失都留给数据库重试。只清除这一轮确认失效的原订阅。
    await transport.rpc('chatter_push_finish', { p_ref: ref, p_lease: lease, p_done: done, p_gone: gone });
    return { codes, gone: gone.length };
  }));
  const codes: number[] = [];
  let gone = 0;
  for (const row of result) {
    if (row.status === 'rejected') throw row.reason;
    codes.push(...row.value.codes);
    gone += row.value.gone;
  }
  return { ok: true, sent: codes.filter(code => code >= 200 && code < 300).length, codes, gone };
}
