import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateReleaseEvidence } from '../check-release-evidence.mjs';

describe('check-release-evidence', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const validEvidence = {
    approvedBy: '@maintainer',
    components: {
      contract: { version: '0.1.0', testStatus: 'passed', verifiedAt: '2026-12-16T12:00:00Z' },
      sdk: { version: '0.1.0', testStatus: 'passed', verifiedAt: '2026-12-16T12:00:00Z' },
      indexer: { version: '0.1.0', testStatus: 'passed', verifiedAt: '2026-12-16T12:00:00Z' },
      notifications: { version: '0.1.0', testStatus: 'passed', verifiedAt: '2026-12-16T12:00:00Z' },
      frontend: { version: '0.1.0', testStatus: 'passed', verifiedAt: '2026-12-16T12:00:00Z' },
    },
  };

  it('passes when all 5 components have fresh, passing, matching evidence', () => {
    const res = validateReleaseEvidence(
      validEvidence,
      { contract: '0.1.0', sdk: '0.1.0', indexer: '0.1.0', notifications: '0.1.0' },
      { now }
    );
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);
  });

  it('fails when a component is missing, stale, failed, or mismatched', () => {
    const broken = {
      approvedBy: '',
      components: {
        ...validEvidence.components,
        contract: { version: '0.2.0', testStatus: 'failed', verifiedAt: '2026-01-01T00:00:00Z' },
      },
    };
    delete broken.components.notifications;

    const res = validateReleaseEvidence(broken, { contract: '0.1.0' }, { now });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('approvedBy')));
    assert.ok(res.errors.some((e) => e.includes('notifications')));
    assert.ok(res.errors.some((e) => e.includes('version mismatch')));
    assert.ok(res.errors.some((e) => e.includes('testStatus')));
    assert.ok(res.errors.some((e) => e.includes('stale')));
  });
});
