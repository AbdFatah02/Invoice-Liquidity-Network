import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseCompatibilityMatrix,
  verifyReleaseCompatibility,
} from '../check-release-compatibility.mjs';

const SAMPLE_MATRIX = `
# Cross-Repo Release Compatibility Matrix

| Contract | SDK | Indexer | Notifications | Frontend |
| --- | --- | --- | --- | --- |
| \`0.1.0\` | \`0.1.0\` | \`0.1.0\` | \`0.1.0\` | \`0.1.0\` |
`;

describe('check-release-compatibility', () => {
  it('passes when contract and package versions match a matrix row', () => {
    const rows = parseCompatibilityMatrix(SAMPLE_MATRIX);
    assert.equal(rows.length, 1);

    const res = verifyReleaseCompatibility({
      matrixMarkdown: SAMPLE_MATRIX,
      currentVersions: {
        contract: '0.1.0',
        sdk: '0.1.0',
        indexer: '0.1.0',
        notifications: '0.1.0',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 0);
  });

  it('fails when a package or contract version is stale or unmapped', () => {
    const res = verifyReleaseCompatibility({
      matrixMarkdown: SAMPLE_MATRIX,
      currentVersions: {
        contract: '0.2.0',
        sdk: '0.1.0',
        indexer: '0.1.0',
        notifications: '0.1.0',
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /contract=0\.2\.0/);
  });

  it('fails cleanly when the compatibility matrix has no rows', () => {
    const res = verifyReleaseCompatibility({
      matrixMarkdown: '# Empty doc',
      currentVersions: {
        contract: '0.1.0',
        sdk: '0.1.0',
        indexer: '0.1.0',
        notifications: '0.1.0',
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /missing or contains no version rows/i);
  });
});
