import { checkReleaseVersion } from './check-release-version.mjs';
const pkg = checkReleaseVersion();
console.log(`[version-check] OK: ${pkg.name}@${pkg.version} (package, lock and plugin match)`);
