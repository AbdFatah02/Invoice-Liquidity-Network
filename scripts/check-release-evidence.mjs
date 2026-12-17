import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REQUIRED_COMPONENTS = ['contract', 'sdk', 'indexer', 'notifications', 'frontend'];

/**
 * Validate release evidence completeness for all required ILN components.
 */
export function validateReleaseEvidence(
  evidence,
  expectedVersions = {},
  { now = new Date(), maxAgeDays = 14 } = {}
) {
  const errors = [];

  if (!evidence || typeof evidence !== 'object') {
    return { ok: false, errors: ['Release evidence payload must be a JSON object.'] };
  }

  if (!evidence.approvedBy || typeof evidence.approvedBy !== 'string' || !evidence.approvedBy.trim()) {
    errors.push('Missing maintainer approval (approvedBy).');
  }

  const components = evidence.components ?? {};
  for (const name of REQUIRED_COMPONENTS) {
    const entry = components[name];
    if (!entry || typeof entry !== 'object') {
      errors.push(`Missing release evidence for component "${name}".`);
      continue;
    }
    if (!entry.version || typeof entry.version !== 'string') {
      errors.push(`Component "${name}" is missing a version string.`);
    } else if (expectedVersions[name] && entry.version !== expectedVersions[name]) {
      errors.push(
        `Component "${name}" version mismatch: expected ${expectedVersions[name]}, got ${entry.version}.`
      );
    }
    if (entry.testStatus !== 'passed') {
      errors.push(`Component "${name}" testStatus must be "passed" (got "${entry.testStatus}").`);
    }
    const verifiedAt = new Date(entry.verifiedAt);
    if (Number.isNaN(verifiedAt.getTime())) {
      errors.push(`Component "${name}" has invalid verifiedAt timestamp.`);
    } else {
      const ageMs = now.getTime() - verifiedAt.getTime();
      if (ageMs > maxAgeDays * 24 * 60 * 60 * 1000) {
        errors.push(`Component "${name}" verification evidence is stale (> ${maxAgeDays} days).`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const evidencePath = process.argv[2];
  if (!evidencePath || !existsSync(evidencePath)) {
    console.error('Usage: node scripts/check-release-evidence.mjs <evidence.json>');
    process.exit(1);
  }
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  const result = validateReleaseEvidence(evidence);
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  console.log('Release evidence completeness check passed.');
}
