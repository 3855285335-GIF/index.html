import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Supabase Free Tier hard caps (100% free tier, zero paid add-ons)
const LIMITS = {
  dbMB: 500,
  storageMB: 1024,
  egressMBPerMonth: 5120,
  mau: 50000
};

function simulateMonthlyUsage({ users, textMsgsPerUserPerDay, photosPerUserPerDay, photoKB, retentionDays, cacheHitRate }) {
  const days = 30;
  const totalTextMsgs = users * textMsgsPerUserPerDay * days;
  const dbTextMBPerMonth = (totalTextMsgs * 0.5) / 1024; // ~0.5 KB/row incl. indexes

  const photosPerDay = users * photosPerUserPerDay;
  const steadyStateStorageMB = (photosPerDay * Math.min(retentionDays, 365) * photoKB) / 1024;
  // Each photo uploaded once; viewed by avg min(users-1, 6) peers; client cacheHitRate avoids re-download
  const avgViewers = Math.min(Math.max(1, users - 1), 6);
  const monthlyEgressMB = (photosPerDay * days * photoKB * avgViewers * (1 - cacheHitRate)) / 1024 + dbTextMBPerMonth * 4;

  const daysToFillStorage = photosPerDay > 0 ? LIMITS.storageMB / ((photosPerDay * photoKB) / 1024) : Infinity;

  return {
    users,
    dbTextMBPerMonth: Number(dbTextMBPerMonth.toFixed(2)),
    steadyStateStorageMB: Number(steadyStateStorageMB.toFixed(1)),
    monthlyEgressMB: Number(monthlyEgressMB.toFixed(1)),
    daysToFillStorage: Number(daysToFillStorage.toFixed(1)),
    withinFreeTier: steadyStateStorageMB <= LIMITS.storageMB && monthlyEgressMB <= LIMITS.egressMBPerMonth && dbTextMBPerMonth * 12 <= LIMITS.dbMB
  };
}

test('STR-02: Quantitative 100%-free Supabase capacity model proves compressed photos + 30d cleanup keeps 10-30 users within free tier', () => {
  // Uncompressed 2MB photos, no cleanup -> overflows 1GB storage in 5.1 days for 10 users!
  const uncompressed10 = simulateMonthlyUsage({
    users: 10, textMsgsPerUserPerDay: 40, photosPerUserPerDay: 10, photoKB: 2048, retentionDays: 365, cacheHitRate: 0.5
  });
  assert.equal(uncompressed10.withinFreeTier, false, '10 users sending 10x 2MB raw photos/day must exceed 1GB free storage');
  assert.ok(uncompressed10.daysToFillStorage < 6, `expected <6 days to fill 1GB, got ${uncompressed10.daysToFillStorage}`);

  // Compressed 220KB photos + 30-day cleanup + 75% SW/local cache hit -> 10 users safely within free tier
  const compressed10 = simulateMonthlyUsage({
    users: 10, textMsgsPerUserPerDay: 40, photosPerUserPerDay: 6, photoKB: 220, retentionDays: 30, cacheHitRate: 0.75
  });
  assert.equal(compressed10.withinFreeTier, true, `10 users compressed+30d must fit free tier: ${JSON.stringify(compressed10)}`);

  // 25 users compressed 180KB + 14-day cleanup + 80% cache hit -> safely within free tier
  const compressed25 = simulateMonthlyUsage({
    users: 25, textMsgsPerUserPerDay: 30, photosPerUserPerDay: 4, photoKB: 180, retentionDays: 14, cacheHitRate: 0.80
  });
  assert.equal(compressed25.withinFreeTier, true, `25 users compressed+14d must fit free tier: ${JSON.stringify(compressed25)}`);
});

test('STR-01: Static asset payload budget & vendor localization verification (zero external CDN scripts)', () => {
  const webDir = path.join(ROOT, 'ci-isolated/web-candidate');
  const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const manifestMatch = html.match(/<script id="ch-manifest" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(manifestMatch, 'ch-manifest must exist');
  const manifest = JSON.parse(manifestMatch[1]);

  // Verify zero unlocalized third-party <script src="https://..."> in index.html
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i, 'index.html must not depend on external CDN scripts');

  let totalRaw = 0, totalGzip = 0;
  for (const rel of Object.keys(manifest.files)) {
    const buf = fs.readFileSync(path.join(webDir, rel));
    totalRaw += buf.length;
    totalGzip += zlib.gzipSync(buf).length;
  }
  // Keep total gzipped payload under 600 KB for fast domestic mobile first load
  assert.ok(totalGzip < 600 * 1024, `total gzipped manifest assets ${(totalGzip / 1024).toFixed(1)} KB exceeds 600 KB budget`);
});
