import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REQUIRED_E2E_FLOWS = ['money-moving', 'indexer', 'oracle', 'notification'];

export const DEFAULT_E2E_SCOPE_MAP = {
  'money-moving': [
    'tests/e2e/lifecycle.test.ts',
    'tests/e2e/lifecycle-fresh.test.ts',
    'tests/e2e/multi-token.test.ts',
    'tests/e2e/disaster-recovery.test.ts',
    'tests/e2e/governance.test.ts',
  ],
  indexer: ['packages/indexer/__tests__/indexer.test.ts', 'indexer/'],
  oracle: ['oracle-service/'],
  notification: ['notifications/'],
};

/**
 * Verify that all critical protocol flows are mapped and no tests/e2e files
 * are unmapped or missing.
 */
export function verifyE2eScopeMapping({
  scopeMap = DEFAULT_E2E_SCOPE_MAP,
  e2eFilesOnDisk = [],
  pathExists = existsSync,
  root = process.cwd(),
}) {
  const errors = [];
  const mappedE2eFiles = new Set();

  for (const flow of REQUIRED_E2E_FLOWS) {
    const targets = scopeMap[flow];
    if (!Array.isArray(targets) || targets.length === 0) {
      errors.push(`Required E2E flow "${flow}" has no mapped targets.`);
      continue;
    }

    for (const target of targets) {
      const fullPath = resolve(root, target);
      if (!pathExists(fullPath)) {
        errors.push(`Mapped target "${target}" for flow "${flow}" does not exist.`);
      }
      if (target.startsWith('tests/e2e/')) {
        mappedE2eFiles.add(target);
      }
    }
  }

  for (const file of e2eFilesOnDisk) {
    if (!mappedE2eFiles.has(file)) {
      errors.push(`E2E test file "${file}" is not mapped to any flow in DEFAULT_E2E_SCOPE_MAP.`);
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '..');
  const e2eDir = resolve(root, 'tests/e2e');
  const e2eFilesOnDisk = existsSync(e2eDir)
    ? readdirSync(e2eDir)
        .filter((f) => f.endsWith('.test.ts'))
        .map((f) => `tests/e2e/${f}`)
    : [];

  const result = verifyE2eScopeMapping({ e2eFilesOnDisk, root });
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  console.log('E2E scope mapping verified for all required protocol flows.');
}
