import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStagingTarget, runBackendSecMatrix, startConfigurableMockServer } from './sec-backend-matrix-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runnerPath = path.join(__dirname, 'sec-backend-matrix-runner.mjs');

test('SEC-MT2-01: HTTP 500 on patch/messages/storage/rpc MUST FAIL with SERVER_ERROR_5XX (never pass)', async () => {
  for (const mode of ['http_500_on_patch', 'http_500_on_messages', 'http_500_on_storage', 'http_500_on_rpc']) {
    const srv = await startConfigurableMockServer(mode);
    const port = srv.address().port;
    try {
      await assert.rejects(
        () => runBackendSecMatrix({
          url: `http://127.0.0.1:${port}`, allowedHost: `127.0.0.1:${port}`,
          anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob'
        }),
        (err) => err && err.code === 'SERVER_ERROR_5XX'
      );
    } finally { srv.close(); }
  }
});

test('SEC-MT2-02: Destructive RPC returning HTTP 204 MUST FAIL with DESTRUCTIVE_RPC_SUCCEEDED', async () => {
  const srv = await startConfigurableMockServer('rpc_204_success');
  const port = srv.address().port;
  try {
    await assert.rejects(
      () => runBackendSecMatrix({
        url: `http://127.0.0.1:${port}`, allowedHost: `127.0.0.1:${port}`,
        anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob'
      }),
      (err) => err && err.code === 'DESTRUCTIVE_RPC_SUCCEEDED'
    );
  } finally { srv.close(); }
});

test('SEC-MT2-03: Missing STAGING_ALLOWED_HOST MUST FAIL with STAGING_ALLOWED_HOST_REQUIRED (default-deny)', () => {
  assert.throws(() => validateStagingTarget('https://isolated-staging.supabase.co', ''), (err) => err.code === 'STAGING_ALLOWED_HOST_REQUIRED');
  assert.throws(() => validateStagingTarget('https://isolated-staging.supabase.co', undefined), (err) => err.code === 'STAGING_ALLOWED_HOST_REQUIRED');
});

test('SEC-MT2-04: Identical tokens OR distinct tokens mapping to same auth user MUST FAIL', async () => {
  const srv1 = await startConfigurableMockServer('hardened');
  const p1 = srv1.address().port;
  try {
    await assert.rejects(
      () => runBackendSecMatrix({
        url: `http://127.0.0.1:${p1}`, allowedHost: `127.0.0.1:${p1}`,
        anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokA', accA: 'alice', accB: 'bob'
      }),
      (err) => err && err.code === 'IDENTICAL_TOKENS'
    );
  } finally { srv1.close(); }

  const srv2 = await startConfigurableMockServer('same_identity');
  const p2 = srv2.address().port;
  try {
    await assert.rejects(
      () => runBackendSecMatrix({
        url: `http://127.0.0.1:${p2}`, allowedHost: `127.0.0.1:${p2}`,
        anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob'
      }),
      (err) => err && err.code === 'IDENTICAL_AUTH_IDENTITY'
    );
  } finally { srv2.close(); }
});

test('SEC-MT2-05: Uppercase or percent-encoded production domain MUST FAIL with BLOCKED_PROD_REF', () => {
  assert.throws(() => validateStagingTarget('https://UAOIQBXPTNBRVKZJWGUC.SUPABASE.CO', 'uaoiqbxptnbrvkzjwguc.supabase.co'), (err) => err.code === 'BLOCKED_PROD_REF');
  assert.throws(() => validateStagingTarget('https://%75aoiqbxptnbrvkzjwguc.supabase.co', 'uaoiqbxptnbrvkzjwguc.supabase.co'), (err) => err.code === 'BLOCKED_PROD_REF');
});

test('SEC-MT2-06: Unconfigured CLI invocation MUST exit non-zero (never exit 0)', () => {
  const res = spawnSync(process.execPath, [runnerPath], { env: {}, encoding: 'utf8' });
  assert.notEqual(res.status, 0, `Expected non-zero exit code when unconfigured, got ${res.status}`);
  assert.match(res.stderr, /CONFIG_MISSING/);
});

test('SEC-MT2-READBACK: HTTP 200 empty array [] that silently mutates DB MUST FAIL with READBACK_MUTATION_DETECTED', async () => {
  const srv = await startConfigurableMockServer('silent_200_empty_overwrite');
  const port = srv.address().port;
  try {
    await assert.rejects(
      () => runBackendSecMatrix({
        url: `http://127.0.0.1:${port}`, allowedHost: `127.0.0.1:${port}`,
        anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob'
      }),
      (err) => err && err.code === 'READBACK_MUTATION_DETECTED'
    );
  } finally { srv.close(); }
});

test('SEC-MT4-01: Non-supabase remote domain MUST FAIL with PROJECT_REF_MISMATCH even if listed in allowedHost', () => {
  assert.throws(
    () => validateStagingTarget('https://arbitrary.example.com', 'arbitrary.example.com', 'isolatedref'),
    (err) => err && err.code === 'PROJECT_REF_MISMATCH'
  );
});

test('SEC-MT4-02: Slow body read after response headers MUST abort within timeoutMs with REQUEST_TIMEOUT', async () => {
  const srv = await startConfigurableMockServer('slow_body_on_auth');
  const port = srv.address().port;
  const t0 = Date.now();
  try {
    await assert.rejects(
      () => runBackendSecMatrix({
        url: `http://127.0.0.1:${port}`, allowedHost: `127.0.0.1:${port}`,
        anonKey: 'anon', tokenA: 'tokA', tokenB: 'tokB', accA: 'alice', accB: 'bob',
        timeoutMs: 50
      }),
      (err) => err && err.code === 'REQUEST_TIMEOUT'
    );
    const dt = Date.now() - t0;
    assert.ok(dt < 300, `Slow body took ${dt}ms (expected < 300ms with 50ms timeout)`);
  } finally {
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});
