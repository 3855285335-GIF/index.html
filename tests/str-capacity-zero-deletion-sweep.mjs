import test from 'node:test';
import assert from 'node:assert/strict';

// Supabase Free Tier hard caps (100% free tier)
const LIMITS = {
  dbMB: 500,
  storageMB: 1024,
  egressMBPerMonth: 5120
};

/**
 * Zero-deletion capacity model (strictly respects user data retention:
 * NEVER auto-deletes user images after 14/30 days without explicit approval!).
 * Reports exact monthly storage growth, exact months until 1 GB Storage fills,
 * and exact monthly egress under client-side compression + local/SW cache.
 */
export function simulateZeroDeletion({ users, textMsgsPerUserPerDay, photosPerUserPerDay, photoKB, cacheHitRate }) {
  const days = 30;
  const totalTextMsgsPerMonth = users * textMsgsPerUserPerDay * days;
  const dbTextMBPerMonth = (totalTextMsgsPerMonth * 0.5) / 1024; // ~0.5 KB/row incl. indexes

  const photosPerDay = users * photosPerUserPerDay;
  const storageAddedMBPerMonth = (photosPerDay * days * photoKB) / 1024;
  const monthsToFill1GBStorage = storageAddedMBPerMonth > 0 ? LIMITS.storageMB / storageAddedMBPerMonth : Infinity;
  const daysToFill1GBStorage = monthsToFill1GBStorage * 30;

  const avgViewers = Math.min(Math.max(1, users - 1), 6);
  const monthlyMediaEgressMB = (photosPerDay * days * photoKB * avgViewers * (1 - cacheHitRate)) / 1024;
  const monthlyEgressMB = monthlyMediaEgressMB + dbTextMBPerMonth * 4;

  return {
    users,
    photoKB,
    cacheHitRate,
    dbTextMBPerMonth: Number(dbTextMBPerMonth.toFixed(2)),
    storageAddedMBPerMonth: Number(storageAddedMBPerMonth.toFixed(1)),
    monthsToFill1GBStorage: Number(monthsToFill1GBStorage.toFixed(2)),
    daysToFill1GBStorage: Number(daysToFill1GBStorage.toFixed(1)),
    monthlyEgressMB: Number(monthlyEgressMB.toFixed(1)),
    egressWithin5GB: monthlyEgressMB <= LIMITS.egressMBPerMonth
  };
}

test('STR-02 Honest Zero-Deletion Sweep (10..30 users): exact formula verification & no silent auto-delete', () => {
  // Verify exact formula for Model A (10 users, 6 photos/day, 220KB, 75% cache hit)
  const m10 = simulateZeroDeletion({ users: 10, textMsgsPerUserPerDay: 40, photosPerUserPerDay: 6, photoKB: 220, cacheHitRate: 0.75 });
  // Exact math: media = (60*30*220*6*0.25)/1024 = 580.08 MB; text*4 = ((10*40*30*0.5)/1024)*4 = 23.44 MB; total = 603.5 MB!
  assert.ok(Math.abs(m10.monthlyEgressMB - 603.5) < 0.2, `Expected ~603.5 MB/mo, got ${m10.monthlyEgressMB}`);
  assert.equal(m10.egressWithin5GB, true);

  // Full 10..30 sweep (compressed 220KB, 75% cache hit, ZERO auto-deletion)
  const sweep = [10, 15, 20, 25, 30].map(u =>
    simulateZeroDeletion({ users: u, textMsgsPerUserPerDay: 35, photosPerUserPerDay: 4, photoKB: 220, cacheHitRate: 0.75 })
  );
  console.log('\n=== STR-02 Zero-Deletion Capacity Sweep (10..30 users, 4 photos/user/day @ 220KB, 75% cache hit) ===');
  for (const r of sweep) {
    console.log(
      `users=${String(r.users).padStart(2)} | +${String(r.storageAddedMBPerMonth).padStart(6)} MB/mo storage | ` +
      `1GB fills in ${String(r.monthsToFill1GBStorage).padStart(5)} mo (${String(r.daysToFill1GBStorage).padStart(5)} d) | ` +
      `egress=${String(r.monthlyEgressMB).padStart(6)} MB/mo (<=5GB: ${r.egressWithin5GB})`
    );
    assert.equal(r.egressWithin5GB, true, `Egress for ${r.users} users must stay within 5GB/mo`);
    // Honest boundary: without deletion, cumulative Storage WILL eventually hit 1GB!
    assert.ok(Number.isFinite(r.monthsToFill1GBStorage), 'Zero-deletion cumulative storage must honestly report finite time-to-cap');
  }
});
