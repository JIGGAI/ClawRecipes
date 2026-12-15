import { checkReleaseVersion } from './check-release-version.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

// Validate packed bytes, never just npm's dry-run listing.
const root = process.cwd();
const source = checkReleaseVersion();
let archive = process.argv[2];
if (!archive) {
  const output = execFileSync('npm', ['pack', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  // npm versions differ in lifecycle-output ordering; do not parse those logs.
  // A fresh checkout contains no old tgz, and npm's canonical filename is stable.
  archive = source.name.replace(/^@/, '').replaceAll('/', '-') + '-' + source.version + '.tgz';
  if (!output.includes(archive)) throw new Error('npm pack did not report expected archive');
}
archive = path.resolve(archive);
const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim().split(String.fromCharCode(10));
for (const entry of entries) {
  if (!entry.startsWith('package/') || entry.split('/').includes('..')) throw new Error('Unsafe archive path');
}
const scratch = mkdtempSync(path.join(tmpdir(), 'release-artifact-'));
try {
  execFileSync('tar', ['-xzf', archive, '-C', scratch]);
  const pkgDir = path.join(scratch, 'package');
  const readJson = (name) => JSON.parse(readFileSync(path.join(pkgDir, name), 'utf8'));
  const pkg = readJson('package.json');
  const manifest = readJson('openclaw.plugin.json');
  if (pkg.name !== source.name || pkg.version !== source.version || manifest.version !== pkg.version) throw new Error('Packed version/name mismatch');
  const kitchen = pkg.name === '@jiggai/kitchen';
  const required = ['package.json', 'openclaw.plugin.json', pkg.main, ...(pkg.openclaw.runtimeExtensions || []), ...(pkg.openclaw.extensions || [])];
  if (kitchen) required.push('.next/BUILD_ID', '.next/required-server-files.json', '.next/routes-manifest.json', '.next/prerender-manifest.json', '.next/build-manifest.json');
  for (const file of required) {
    const stat = statSync(path.join(pkgDir, file));
    if (!stat.isFile() || !stat.size) throw new Error('Missing/empty runtime artifact: ' + file);
  }
  for (const prefix of kitchen ? ['package/.next/server/', 'package/.next/static/', 'package/public/'] : ['package/recipes/']) {
    if (!entries.some((entry) => entry.startsWith(prefix) && !entry.endsWith('/'))) throw new Error('Missing runtime assets: ' + prefix);
  }
  // Reuse installed dependencies: this is a packed JS import smoke, not a clean
  // consumer installation or registration against an actual gateway.
  symlinkSync(path.join(root, 'node_modules'), path.join(pkgDir, 'node_modules'), 'dir');
  const home = path.join(scratch, 'home'); mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/^(OPENCLAW_|CLAWDBOT_|MOLTBOT_|ACTIONS_ID_TOKEN_)/.test(key) || /(?:TOKEN|SECRET|PASSWORD|API_KEY)$/.test(key)) delete env[key];
  env.OPENCLAW_STATE_DIR = path.join(home, '.openclaw');
  env.OPENCLAW_CONFIG_PATH = path.join(home, '.openclaw/openclaw.json');
  execFileSync(process.execPath, ['--input-type=module', '-e', 'const m = await import(process.argv[1]); if (!m.default && !m.register) throw new Error("Missing plugin export");', pathToFileURL(path.join(pkgDir, pkg.main)).href], { cwd: home, env, stdio: 'inherit', timeout: 30000 });
  console.log('[runtime-package] verified actual archive and isolated-HOME import:', path.basename(archive));
  console.log('sha256:', createHash('sha256').update(readFileSync(archive)).digest('hex'));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
