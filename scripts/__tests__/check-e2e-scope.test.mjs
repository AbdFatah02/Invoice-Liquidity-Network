import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_E2E_SCOPE_MAP, verifyE2eScopeMapping } from '../check-e2e-scope.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

describe('check-e2e-scope', () => {
  it('passes against the repository E2E directory and all required flows', () => {
    const e2eFilesOnDisk = readdirSync(resolve(ROOT, 'tests/e2e'))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => `tests/e2e/${f}`);

    const res = verifyE2eScopeMapping({ e2eFilesOnDisk, root: ROOT });
    assert.equal(res.ok, true, res.errors.join('\n'));
  });

  it('fails when a required flow is missing or an E2E file is unmapped', () => {
    const incompleteMap = {
      ...DEFAULT_E2E_SCOPE_MAP,
      oracle: [],
    };
    const res = verifyE2eScopeMapping({
      scopeMap: incompleteMap,
      e2eFilesOnDisk: ['tests/e2e/lifecycle.test.ts', 'tests/e2e/unmapped-flow.test.ts'],
      root: ROOT,
    });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('oracle')));
    assert.ok(res.errors.some((e) => e.includes('unmapped-flow.test.ts')));
  });
});
