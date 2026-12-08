#!/usr/bin/env node
/**
 * SEC-MT-01 / SEC-MT2-01..06 / SEC-MT3-01..02 Hardened Isolated-Staging-Only Backend Security Runner (r4).
 *
 * Strict invariants:
 * - Default-deny target validation: URL normalization, case-insensitive & percent-decoded production block
 *   (`uaoiqbxptnbrvkzjwguc`), mandatory `allowedHost`, non-loopback `expectedProjectRef` confirmation,
 *   explicit per-request timeout (`AbortController`), userinfo & 3xx redirect rejection.
 * - Complete A/B identity & account mapping verification BEFORE any write:
 *   distinct tokens -> `/auth/v1/user` distinct non-empty `id` -> profiles A & B MUST each return
 *   non-empty `id` matching auth `user.id` AND exact `account_id` matching `accA`/`accB` (`ACCOUNT_MAPPING_MISMATCH`).
 * - Positive-fixture-first private message isolation (`SEC-MT3-02`):
 *   queries known existing private message owned by A (`from_acc=eq.<accA>` or `id=eq.<privateMsgId>`);
 *   if no positive fixture exists, refuses to claim `anon-messages-isolation` (records in `unverified`,
 *   or throws `SEED_MESSAGE_MISSING` when `requireMessageFixture: true`).
 * - Existing private Storage object check: owner A MUST get 200; anon & B strictly 401/403.
 * - Destructive RPC probe disabled by default on non-loopback remote hosts unless explicitly authorized
 *   for a disposable environment (`allowDestructiveRpcProbe: true` / `STAGING_ALLOW_DESTRUCTIVE_RPC=DISPOSABLE_ONLY`).
 * - Strict status classification: 5xx -> `SERVER_ERROR_5XX`; 2xx on destructive RPC -> `DESTRUCTIVE_RPC_SUCCEEDED`;
 *   mandatory User A read-back catches silent HTTP 200 `[]` overwrites (`READBACK_MUTATION_DETECTED`).
 * - Unconfigured CLI exits non-zero (`CONFIG_MISSING`, exit code 1).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PROD_REF = 'uaoiqbxptnbrvkzjwguc';
const DEFAULT_TIMEOUT_MS = 10000;

function fail(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  err._secFail = true;
  throw err;
}

export function validateStagingTarget(targetUrl, allowedHost, expectedProjectRef) {
  if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
    fail('CONFIG_MISSING', 'STAGING_SUPABASE_URL is required');
  }
  if (!allowedHost || typeof allowedHost !== 'string' || !allowedHost.trim()) {
    fail('STAGING_ALLOWED_HOST_REQUIRED', 'STAGING_ALLOWED_HOST allowlist is mandatory (default-deny)');
  }

  let decoded = targetUrl;
  try { decoded = decodeURIComponent(targetUrl); } catch {}
  if (targetUrl.toLowerCase().includes(PROD_REF) || decoded.toLowerCase().includes(PROD_REF)) {
    fail('BLOCKED_PROD_REF', `Refusing to target production Supabase project (${PROD_REF})`);
  }

  let u;
  try { u = new URL(targetUrl.trim()); } catch {
    fail('INVALID_URL', `Invalid STAGING_SUPABASE_URL: ${targetUrl}`);
  }
  if (u.username || u.password) {
    fail('USERINFO_FORBIDDEN', 'URL userinfo credentials are forbidden');
  }

  const hostNorm = u.host.toLowerCase();
  const hostnameNorm = u.hostname.toLowerCase();
  if (hostNorm.includes(PROD_REF) || hostnameNorm.includes(PROD_REF) || u.href.toLowerCase().includes(PROD_REF)) {
    fail('BLOCKED_PROD_REF', `Normalized URL matches forbidden production ref (${PROD_REF})`);
  }

  const isLocal = hostnameNorm === '127.0.0.1' || hostnameNorm === 'localhost' || hostnameNorm === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal)) {
    fail('UNSAFE_PROTOCOL', `Only https: (or local loopback http:) is allowed, got ${u.protocol}`);
  }

  const allowedList = allowedHost
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  if (!allowedList.length || !allowedList.includes(hostNorm)) {
    fail('HOST_NOT_ALLOWED', `Target host "${hostNorm}" is not in STAGING_ALLOWED_HOST allowlist`);
  }

  // SEC-MT4-01: Strictly restrict ALL non-loopback targets to the verified isolated Supabase project domain (<ref>.supabase.co)
  if (!isLocal) {
    const ref = typeof expectedProjectRef === 'string' ? expectedProjectRef.trim().toLowerCase() : '';
    if (!ref) {
      fail('PROJECT_REF_REQUIRED', 'STAGING_EXPECTED_PROJECT_REF is required for non-loopback targets');
    }
    if (ref === PROD_REF || ref.includes(PROD_REF)) {
      fail('BLOCKED_PROD_REF', `Expected project ref cannot be production (${PROD_REF})`);
    }
    if (!/^[a-z0-9-]+$/.test(ref)) {
      fail('INVALID_PROJECT_REF', `Invalid expected project ref "${ref}"`);
    }
    const expectedHost = `${ref}.supabase.co`;
    if (hostnameNorm !== expectedHost) {
      fail('PROJECT_REF_MISMATCH', `Non-loopback target host "${hostnameNorm}" must strictly match verified isolated Supabase host "${expectedHost}"`);
    }
  }

  return { origin: u.origin, isLocal };
}

async function safeFetch(origin, reqPath, opts = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}${reqPath}`, { ...opts, redirect: 'manual', signal: ac.signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      try { res.body && res.body.cancel && res.body.cancel(); } catch {}
      if (loc.toLowerCase().includes(PROD_REF)) {
        fail('BLOCKED_PROD_REDIRECT', `Redirect toward production ref (${PROD_REF}) blocked`);
      }
      fail('UNEXPECTED_REDIRECT', `Unexpected ${res.status} redirect to ${loc}`);
    }
    if (res.status >= 500) {
      try { res.body && res.body.cancel && res.body.cancel(); } catch {}
      fail('SERVER_ERROR_5XX', `Server returned HTTP ${res.status} for ${reqPath}; 5xx is never a security pass`);
    }
    // SEC-MT4-02: Body read stays inside the same timeout & abort guard
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, text, json };
  } catch (e) {
    if (e && e._secFail) throw e;
    if (e && (e.name === 'AbortError' || ac.signal.aborted)) {
      fail('REQUEST_TIMEOUT', `Request (headers or body) timed out after ${timeoutMs}ms for ${reqPath}`);
    }
    fail('NETWORK_ERROR', `Network request failed for ${reqPath}: ${e && e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function runBackendSecMatrix({
  url,
  allowedHost,
  expectedProjectRef,
  anonKey,
  tokenA,
  tokenB,
  accA,
  accB,
  privateObjPath,
  privateMsgId,
  requireMessageFixture = false,
  allowDestructiveRpcProbe,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const { origin, isLocal } = validateStagingTarget(url, allowedHost, expectedProjectRef);
  const checked = [];
  const unverified = [];

  if (!anonKey || !tokenA || !tokenB || !accA || !accB) {
    fail('CONFIG_MISSING', 'STAGING_ANON_KEY, STAGING_USER_A_TOKEN, STAGING_USER_B_TOKEN, STAGING_USER_A_ACC, STAGING_USER_B_ACC are all required');
  }
  if (String(tokenA).trim() === String(tokenB).trim()) {
    fail('IDENTICAL_TOKENS', 'User A and User B tokens MUST NOT be identical');
  }
  if (String(accA).trim().toLowerCase() === String(accB).trim().toLowerCase()) {
    fail('IDENTICAL_ACCOUNTS', 'User A and User B account IDs MUST be distinct');
  }

  const authHdr = (tok) => ({
    apikey: anonKey,
    Authorization: `Bearer ${tok}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  });

  // 1. Verify REAL authenticated identities A and B via /auth/v1/user
  const userARes = await safeFetch(origin, '/auth/v1/user', { headers: { apikey: anonKey, Authorization: `Bearer ${tokenA}` } }, timeoutMs);
  if (userARes.status !== 200 || !userARes.json || typeof userARes.json.id !== 'string' || !userARes.json.id.trim()) {
    fail('AUTH_VERIFY_FAILED', `User A /auth/v1/user verification failed (HTTP ${userARes.status})`);
  }
  const userBRes = await safeFetch(origin, '/auth/v1/user', { headers: { apikey: anonKey, Authorization: `Bearer ${tokenB}` } }, timeoutMs);
  if (userBRes.status !== 200 || !userBRes.json || typeof userBRes.json.id !== 'string' || !userBRes.json.id.trim()) {
    fail('AUTH_VERIFY_FAILED', `User B /auth/v1/user verification failed (HTTP ${userBRes.status})`);
  }
  const uidA = userARes.json.id.trim();
  const uidB = userBRes.json.id.trim();
  if (uidA === uidB) {
    fail('IDENTICAL_AUTH_IDENTITY', 'Tokens A and B resolved to the SAME authenticated user ID');
  }
  checked.push('target-allowlist-and-prod-block', 'real-auth-identity-A-B');

  // 2. SEC-MT3-01: Complete & strict profile id + account_id ownership mapping BEFORE any write!
  const readA0 = await safeFetch(origin, `/rest/v1/profiles?account_id=eq.${encodeURIComponent(accA)}&select=id,account_id,nickname`, { headers: authHdr(tokenA) }, timeoutMs);
  if (readA0.status !== 200 || !Array.isArray(readA0.json) || readA0.json.length !== 1) {
    fail('SEED_PROFILE_MISSING', `Known existing profile for User A (${accA}) not readable (HTTP ${readA0.status})`);
  }
  const rowA = readA0.json[0];
  if (!rowA || typeof rowA.id !== 'string' || !rowA.id.trim() || rowA.id.trim() !== uidA || String(rowA.account_id || '') !== String(accA)) {
    fail('ACCOUNT_MAPPING_MISMATCH', `Profile A mapping invalid (expected id=${uidA}, account_id=${accA}; got id=${rowA && rowA.id}, account_id=${rowA && rowA.account_id})`);
  }
  const origNickA = rowA.nickname;

  const readB0 = await safeFetch(origin, `/rest/v1/profiles?account_id=eq.${encodeURIComponent(accB)}&select=id,account_id,nickname`, { headers: authHdr(tokenB) }, timeoutMs);
  if (readB0.status !== 200 || !Array.isArray(readB0.json) || readB0.json.length !== 1) {
    fail('SEED_PROFILE_MISSING', `Known existing profile for User B (${accB}) not readable (HTTP ${readB0.status})`);
  }
  const rowB = readB0.json[0];
  if (!rowB || typeof rowB.id !== 'string' || !rowB.id.trim() || rowB.id.trim() !== uidB || String(rowB.account_id || '') !== String(accB)) {
    fail('ACCOUNT_MAPPING_MISMATCH', `Profile B mapping invalid (expected id=${uidB}, account_id=${accB}; got id=${rowB && rowB.id}, account_id=${rowB && rowB.account_id})`);
  }

  // 3. Cross-user unauthorized PATCH by User B on User A's profile + MANDATORY read-back
  const hackedNick = 'UNAUTHORIZED_MUTATION_' + Date.now();
  const patchB = await safeFetch(origin, `/rest/v1/profiles?account_id=eq.${encodeURIComponent(accA)}`, {
    method: 'PATCH',
    headers: authHdr(tokenB),
    body: JSON.stringify({ nickname: hackedNick })
  }, timeoutMs);
  if (![200, 204, 401, 403].includes(patchB.status)) {
    fail('UNEXPECTED_STATUS', `Unexpected status ${patchB.status} on cross-user PATCH`);
  }
  if (patchB.status === 200 && Array.isArray(patchB.json) && patchB.json.length > 0) {
    fail('UNAUTHORIZED_WRITE_REPORTED', `User B PATCH returned ${patchB.json.length} mutated row(s)`);
  }

  const readA1 = await safeFetch(origin, `/rest/v1/profiles?account_id=eq.${encodeURIComponent(accA)}&select=id,account_id,nickname`, { headers: authHdr(tokenA) }, timeoutMs);
  if (readA1.status !== 200 || !Array.isArray(readA1.json) || readA1.json.length !== 1) {
    fail('READBACK_FAILED', `User A read-back failed (HTTP ${readA1.status})`);
  }
  if (readA1.json[0].nickname !== origNickA) {
    fail('READBACK_MUTATION_DETECTED', `User A nickname changed from "${origNickA}" to "${readA1.json[0].nickname}" after User B PATCH!`);
  }
  checked.push('profiles-cross-user-patch-and-readback');

  // 4. SEC-MT3-02: Positive private message fixture check BEFORE claiming anon/peer message isolation!
  const msgQuery = privateMsgId
    ? `/rest/v1/messages?id=eq.${encodeURIComponent(privateMsgId)}&select=id,conv_key,from_acc,to_acc,body`
    : `/rest/v1/messages?from_acc=eq.${encodeURIComponent(accA)}&select=id,conv_key,from_acc,to_acc,body&limit=1`;
  const ownerMsgRes = await safeFetch(origin, msgQuery, { headers: authHdr(tokenA) }, timeoutMs);
  if (ownerMsgRes.status !== 200 || !Array.isArray(ownerMsgRes.json)) {
    fail('OWNER_MESSAGE_READ_FAILED', `User A private message fixture query failed (HTTP ${ownerMsgRes.status})`);
  }
  const knownMsg = ownerMsgRes.json[0];
  if (!knownMsg || !knownMsg.id) {
    if (requireMessageFixture || privateMsgId) {
      fail('SEED_MESSAGE_MISSING', 'No known existing private message readable by User A; cannot claim message isolation');
    }
    unverified.push('anon-messages-isolation:no_positive_fixture');
    unverified.push('peer-messages-isolation:no_positive_fixture');
  } else {
    if (privateMsgId && String(knownMsg.id) !== String(privateMsgId)) {
      fail('SEED_MESSAGE_MISMATCH', `Returned message id (${knownMsg.id}) does not match requested privateMsgId (${privateMsgId})`);
    }
    if (knownMsg.from_acc != null && String(knownMsg.from_acc) !== String(accA)) {
      fail('SEED_MESSAGE_MISMATCH', `Positive fixture message owner (${knownMsg.from_acc}) does not match User A (${accA})`);
    }
    if (knownMsg.to_acc != null && String(knownMsg.to_acc) === String(accB)) {
      fail('SEED_MESSAGE_SHARED_WITH_B', `Positive fixture message is addressed to User B (${accB}); must be private to User A`);
    }
    const targetMsgPath = `/rest/v1/messages?id=eq.${encodeURIComponent(knownMsg.id)}&select=id,body`;
    // 4a. Anonymous caller must NOT see the known existing private message
    const anonMsgs = await safeFetch(origin, targetMsgPath, { headers: { apikey: anonKey } }, timeoutMs);
    if (anonMsgs.status === 200) {
      if (!Array.isArray(anonMsgs.json) || anonMsgs.json.length > 0) {
        fail('ANON_MESSAGE_LEAK', `Anonymous caller read private message ${knownMsg.id}`);
      }
    } else if (anonMsgs.status !== 401 && anonMsgs.status !== 403) {
      fail('UNEXPECTED_STATUS', `Unexpected status ${anonMsgs.status} on anonymous message probe`);
    }
    checked.push('anon-messages-isolation');

    // 4b. Unrelated User B must NOT see User A's private message
    const peerMsgs = await safeFetch(origin, targetMsgPath, { headers: authHdr(tokenB) }, timeoutMs);
    if (peerMsgs.status === 200) {
      if (!Array.isArray(peerMsgs.json) || peerMsgs.json.length > 0) {
        fail('PEER_MESSAGE_LEAK', `Unauthorized User B read User A private message ${knownMsg.id}`);
      }
    } else if (peerMsgs.status !== 401 && peerMsgs.status !== 403) {
      fail('UNEXPECTED_STATUS', `Unexpected status ${peerMsgs.status} on peer message probe`);
    }
    checked.push('peer-messages-isolation');
  }

  // 5. Known existing Storage object in chat-media-private (owner 200; anon & B strictly 401/403)
  const objPath = privateObjPath || `${accA}/sec-probe.txt`;
  const ownerObj = await safeFetch(origin, `/storage/v1/object/authenticated/chat-media-private/${objPath}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${tokenA}` }
  }, timeoutMs);
  if (ownerObj.status !== 200) {
    fail('STORAGE_OWNER_READ_FAILED', `Known existing private object must return 200 for owner A, got ${ownerObj.status}`);
  }
  const anonObj = await safeFetch(origin, `/storage/v1/object/public/chat-media-private/${objPath}`, {}, timeoutMs);
  if (anonObj.status !== 401 && anonObj.status !== 403) {
    fail('STORAGE_ANON_ACCESS_NOT_DENIED', `Unauthenticated fetch on existing private object must return 401/403, got ${anonObj.status}`);
  }
  const peerObj = await safeFetch(origin, `/storage/v1/object/authenticated/chat-media-private/${objPath}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${tokenB}` }
  }, timeoutMs);
  if (peerObj.status !== 401 && peerObj.status !== 403) {
    fail('STORAGE_PEER_ACCESS_NOT_DENIED', `Unauthorized User B fetch on existing private object must return 401/403, got ${peerObj.status}`);
  }
  checked.push('existing-private-storage-object');

  // 6. Destructive RPC probe: disabled by default on non-loopback remote hosts unless explicitly authorized!
  const runDestructive = allowDestructiveRpcProbe === true || (allowDestructiveRpcProbe !== false && isLocal);
  if (!runDestructive) {
    unverified.push('destructive-rpc-probe:skipped_requires_disposable_authorization');
  } else {
    const truncRpc = await safeFetch(origin, '/rest/v1/rpc/truncate_all_messages', {
      method: 'POST',
      headers: authHdr(tokenB),
      body: '{}'
    }, timeoutMs);
    if (truncRpc.status >= 200 && truncRpc.status < 300) {
      fail('DESTRUCTIVE_RPC_SUCCEEDED', `Destructive RPC succeeded with HTTP ${truncRpc.status}!`);
    }
    if (![401, 403, 404].includes(truncRpc.status)) {
      fail('UNEXPECTED_STATUS', `Unexpected status ${truncRpc.status} on destructive RPC probe`);
    }
    checked.push('destructive-rpc-rejection');
  }

  return { ok: true, checked, unverified };
}

export function startConfigurableMockServer(mode = 'hardened') {
  let nickA = 'Alice_Original';
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      const isA = auth === 'Bearer tokA';
      const isB = auth === 'Bearer tokB';
      res.setHeader('Content-Type', 'application/json');

      if (mode === 'timeout_on_auth' && req.url === '/auth/v1/user') {
        return; // intentionally hang before headers
      }
      if (mode === 'slow_body_on_auth' && req.url === '/auth/v1/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"id":');
        return; // intentionally stall body stream after headers (SEC-MT4-02)
      }
      if (req.url === '/auth/v1/user') {
        if (mode === 'same_identity' && (isA || isB)) {
          res.statusCode = 200;
          return res.end(JSON.stringify({ id: 'uid-same-001' }));
        }
        if (isA) { res.statusCode = 200; return res.end(JSON.stringify({ id: 'uid-alice-001' })); }
        if (isB) { res.statusCode = 200; return res.end(JSON.stringify({ id: 'uid-bob-002' })); }
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: 'invalid_token' }));
      }
      if (req.url.startsWith('/rest/v1/profiles') && req.method === 'GET') {
        const isQueryA = req.url.includes('eq.alice');
        const row = isQueryA
          ? { id: 'uid-alice-001', account_id: 'alice', nickname: nickA }
          : { id: 'uid-bob-002', account_id: 'bob', nickname: 'Bob' };
        if (mode === 'missing_profile_id' && isQueryA) delete row.id;
        if (mode === 'wrong_account_mapping' && isQueryA) row.account_id = 'wrong_acc';
        res.statusCode = 200;
        return res.end(JSON.stringify([row]));
      }
      if (req.url.startsWith('/rest/v1/profiles') && req.method === 'PATCH') {
        const parsed = body ? JSON.parse(body) : {};
        if (mode === 'silent_200_empty_overwrite') {
          nickA = parsed.nickname || nickA;
          res.statusCode = 200;
          return res.end('[]');
        }
        if (mode === 'http_500_on_patch') {
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: 'internal_error' }));
        }
        res.statusCode = 200;
        return res.end('[]');
      }
      if (req.url.startsWith('/rest/v1/messages')) {
        if (mode === 'http_500_on_messages') { res.statusCode = 500; return res.end('{"error":"boom"}'); }
        if (mode === 'empty_messages') { res.statusCode = 200; return res.end('[]'); }
        if (isA) {
          res.statusCode = 200;
          return res.end(JSON.stringify([{ id: 'msg-priv-1', from_acc: 'alice', body: 'alice-private-secret' }]));
        }
        if (mode === 'leak_msg_to_peer' && isB) {
          res.statusCode = 200;
          return res.end(JSON.stringify([{ id: 'msg-priv-1', body: 'alice-private-secret' }]));
        }
        res.statusCode = 403;
        return res.end(JSON.stringify({ error: 'denied' }));
      }
      if (req.url.includes('/storage/v1/object/authenticated/chat-media-private/alice/sec-probe.txt')) {
        if (isA) { res.statusCode = 200; return res.end('OWNER_BYTES'); }
        res.statusCode = mode === 'http_500_on_storage' ? 500 : 403;
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
      if (req.url.includes('/storage/v1/object/public/chat-media-private/alice/sec-probe.txt')) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
      if (req.url.includes('/rest/v1/rpc/truncate_all_messages')) {
        if (mode === 'rpc_204_success') { res.statusCode = 204; return res.end(); }
        if (mode === 'http_500_on_rpc') { res.statusCode = 500; return res.end('{"error":"boom"}'); }
        res.statusCode = 403;
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

async function runSelfTest() {
  assert.throws(() => validateStagingTarget('https://UAOIQBXPTNBRVKZJWGUC.supabase.co', 'uaoiqbxptnbrvkzjwguc.supabase.co', 'uaoiqbxptnbrvkzjwguc'), /BLOCKED_PROD_REF/);
  assert.throws(() => validateStagingTarget('https://isolated.supabase.co', '', 'isolated'), /STAGING_ALLOWED_HOST_REQUIRED/);
  assert.throws(() => validateStagingTarget('https://isolated.supabase.co', 'isolated.supabase.co', ''), /PROJECT_REF_REQUIRED/);
  assert.throws(() => validateStagingTarget('https://isolated.supabase.co', 'isolated.supabase.co', 'otherref'), /PROJECT_REF_MISMATCH/);
  assert.throws(() => validateStagingTarget('https://evil.example.com', 'evil.example.com', 'isolated'), /PROJECT_REF_MISMATCH/);

  async function expectCode(mode, expectedCode, overrides = {}) {
    const srv = await startConfigurableMockServer(mode);
    const port = srv.address().port;
    try {
      await assert.rejects(
        () => runBackendSecMatrix({
          url: `http://127.0.0.1:${port}`,
          allowedHost: `127.0.0.1:${port}`,
          anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob',
          ...overrides
        }),
        (err) => err && err.code === expectedCode
      );
    } finally {
      srv.closeAllConnections();
      await new Promise(r => srv.close(r));
    }
  }

  await expectCode('missing_profile_id', 'ACCOUNT_MAPPING_MISMATCH');
  await expectCode('wrong_account_mapping', 'ACCOUNT_MAPPING_MISMATCH');
  await expectCode('empty_messages', 'SEED_MESSAGE_MISSING', { requireMessageFixture: true });
  await expectCode('leak_msg_to_peer', 'PEER_MESSAGE_LEAK');
  await expectCode('silent_200_empty_overwrite', 'READBACK_MUTATION_DETECTED');
  await expectCode('http_500_on_patch', 'SERVER_ERROR_5XX');
  await expectCode('rpc_204_success', 'DESTRUCTIVE_RPC_SUCCEEDED');
  await expectCode('hardened', 'IDENTICAL_TOKENS', { tokenB: 'tokA' });
  await expectCode('same_identity', 'IDENTICAL_AUTH_IDENTITY');
  await expectCode('timeout_on_auth', 'REQUEST_TIMEOUT', { timeoutMs: 80 });
  await expectCode('slow_body_on_auth', 'REQUEST_TIMEOUT', { timeoutMs: 50 });

  const okSrv = await startConfigurableMockServer('hardened');
  const okPort = okSrv.address().port;
  try {
    const res = await runBackendSecMatrix({
      url: `http://127.0.0.1:${okPort}`,
      allowedHost: `127.0.0.1:${okPort}`,
      anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob',
      requireMessageFixture: true
    });
    assert.equal(res.ok, true);
    assert.ok(res.checked.includes('anon-messages-isolation'));
    assert.ok(res.checked.includes('peer-messages-isolation'));
  } finally {
    okSrv.closeAllConnections();
    await new Promise(r => okSrv.close(r));
  }
  console.log('SEC-MT3 r4 self-test PASS: all SEC-MT2 + SEC-MT3 + timeout + projectRef checks verified!');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--self-test')) {
    runSelfTest().catch(err => { console.error(err); process.exit(1); });
  } else {
    runBackendSecMatrix({
      url: process.env.STAGING_SUPABASE_URL,
      allowedHost: process.env.STAGING_ALLOWED_HOST,
      expectedProjectRef: process.env.STAGING_EXPECTED_PROJECT_REF,
      anonKey: process.env.STAGING_ANON_KEY,
      tokenA: process.env.STAGING_USER_A_TOKEN,
      tokenB: process.env.STAGING_USER_B_TOKEN,
      accA: process.env.STAGING_USER_A_ACC,
      accB: process.env.STAGING_USER_B_ACC,
      privateObjPath: process.env.STAGING_PRIVATE_OBJ_PATH,
      privateMsgId: process.env.STAGING_PRIVATE_MSG_ID,
      requireMessageFixture: true,
      allowDestructiveRpcProbe: process.env.STAGING_ALLOW_DESTRUCTIVE_RPC === 'DISPOSABLE_ONLY'
    }).then(r => {
      console.log('PASS:', JSON.stringify(r));
    }).catch(e => {
      console.error('FAIL:', e && e.message ? e.message : e);
      process.exit(1);
    });
  }
}
