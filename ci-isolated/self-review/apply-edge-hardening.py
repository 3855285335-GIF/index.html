from pathlib import Path
import sys
p=Path(sys.argv[1]); s=p.read_text()
def replace(old,new):
 global s
 assert s.count(old)==1,old[:100]
 s=s.replace(old,new)
replace('''  if (rateBucket.size > RATE_MAX_ENTRIES) {
    for (const [k, v] of rateBucket.entries()) {
      if (nowMs >= v.resetAt) rateBucket.delete(k);
    }
  }
  const rec = rateBucket.get(actor);
  if (!rec || nowMs >= rec.resetAt) {''','''  const rec = rateBucket.get(actor);
  if (!rec || nowMs >= rec.resetAt) {
    if (!rec && rateBucket.size >= RATE_MAX_ENTRIES) {
      for (const [k, v] of rateBucket) {
        if (nowMs >= v.resetAt) rateBucket.delete(k);
      }
      if (rateBucket.size >= RATE_MAX_ENTRIES) return false;
    }''')
replace('''  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, ctl ? { ...init, signal: ctl.signal } : init);
  } finally {
    if (timer) clearTimeout(timer);
  }''','''  let timer;
  try {
    const operation = async () => {
      const res = await fetchImpl(url, ctl ? { ...init, signal: ctl.signal } : init);
      if (!res.ok) {
        if (res.body) void res.body.cancel().catch(() => {});
        return { ok: false, status: res.status };
      }
      const data = await res.json();
      return { ok: true, status: res.status, json: async () => data };
    };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('upstream timeout');
        err.name = 'AbortError';
        reject(err);
        ctl?.abort();
      }, timeoutMs);
    });
    return await Promise.race([operation(), deadline]);
  } finally {
    clearTimeout(timer);
  }''')
p.write_text(s)
