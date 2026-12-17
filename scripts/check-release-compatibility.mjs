import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Parse markdown table rows from the Cross-Repo Release Compatibility Matrix.
 */
export function parseCompatibilityMatrix(markdown) {
  const rows = [];
  const lines = markdown.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim().replace(/^`|`$/g, ''));

    if (cells.length < 5) continue;
    if (cells[0].toLowerCase() === 'contract' || /^-+$/.test(cells[0])) continue;

    rows.push({
      contract: cells[0],
      sdk: cells[1],
      indexer: cells[2],
      notifications: cells[3],
      frontend: cells[4],
    });
  }

  return rows;
}

/**
 * Verify that the current contract and package versions match an entry
 * in the compatibility matrix.
 */
export function verifyReleaseCompatibility({ matrixMarkdown, currentVersions }) {
  const rows = parseCompatibilityMatrix(matrixMarkdown);
  if (rows.length === 0) {
    return {
      ok: false,
      errors: ['Compatibility matrix is missing or contains no version rows.'],
    };
  }

  const matchingRow = rows.find(
    (row) =>
      row.contract === currentVersions.contract &&
      row.sdk === currentVersions.sdk &&
      row.indexer === currentVersions.indexer &&
      row.notifications === currentVersions.notifications
  );

  if (!matchingRow) {
    return {
      ok: false,
      errors: [
        `No compatibility matrix row matches current versions: ` +
          `contract=${currentVersions.contract}, sdk=${currentVersions.sdk}, ` +
          `indexer=${currentVersions.indexer}, notifications=${currentVersions.notifications}`,
      ],
    };
  }

  return { ok: true, matchedRow: matchingRow, errors: [] };
}

function readJsonVersion(root, relPath) {
  const data = JSON.parse(readFileSync(resolve(root, relPath), 'utf8'));
  return data.version;
}

function readContractVersion(root) {
  const manifest = JSON.parse(readFileSync(resolve(root, 'docs/version-manifest.json'), 'utf8'));
  const version = manifest?.contract?.version;
  if (!version) throw new Error('Unable to read contract.version from docs/version-manifest.json');
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '..');
  const matrixMarkdown = readFileSync(resolve(root, 'docs/cross-repo-sync.md'), 'utf8');
  const currentVersions = {
    contract: readContractVersion(root),
    sdk: readJsonVersion(root, 'sdk/package.json'),
    indexer: readJsonVersion(root, 'packages/indexer/package.json'),
    notifications: readJsonVersion(root, 'notifications/package.json'),
  };
  const result = verifyReleaseCompatibility({ matrixMarkdown, currentVersions });
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  console.log('Release compatibility matrix verified:', result.matchedRow);
}
