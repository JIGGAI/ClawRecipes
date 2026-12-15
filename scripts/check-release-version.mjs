import { readFileSync } from 'node:fs';
import path from 'node:path';

// Check before lifecycle synchronization can hide mismatches.
export function checkReleaseVersion(root = process.cwd(), expected = process.env.RELEASE_VERSION) {
  const read = (file) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  const pkg = read('package.json');
  const lock = read('package-lock.json');
  const plugin = read('openclaw.plugin.json');
  const version = pkg.version;
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Invalid package version');
  for (const [label, value] of [['lock', lock.version], ['lock root', lock.packages?.['']?.version], ['plugin', plugin.version], ...(expected === undefined ? [] : [['reviewed input', expected]])]) {
    if (value !== version) throw new Error(`Release version mismatch: ${label} must equal ${version}`);
  }
  if (lock.name !== pkg.name || lock.packages?.['']?.name !== pkg.name) throw new Error('Release package/lock name mismatch');
  return pkg;
}
