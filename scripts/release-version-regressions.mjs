import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { checkReleaseVersion } from './check-release-version.mjs';
const verifier = fileURLToPath(new URL('./verify-runtime-package.mjs', import.meta.url));
function fixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), 'release-version-test-'));
  const pkg = { name: '@test/release', version: '1.2.3' };
  const lock = { ...pkg, lockfileVersion: 3, packages: { '': { ...pkg } } };
  const plugin = { version: pkg.version };
  const write = () => { for (const [file, value] of [['package.json', pkg], ['package-lock.json', lock], ['openclaw.plugin.json', plugin]]) writeFileSync(path.join(root, file), JSON.stringify(value)); };
  try { write(); run({ root, pkg, lock, plugin, write }); } finally { rmSync(root, { recursive: true, force: true }); }
}
test('matching versions pass', () => fixture(({ root }) => assert.equal(checkReleaseVersion(root, '1.2.3').version, '1.2.3')));
for (const input of ['', 'v1.2.3', '1.2.4', '1.2.3 ']) test('reject input ' + JSON.stringify(input), () => fixture(({ root }) => assert.throws(() => checkReleaseVersion(root, input), /mismatch/)));
for (const field of ['package', 'lock', 'lock root', 'plugin', 'missing lock root']) test('reject ' + field, () => fixture(({ root, pkg, lock, plugin, write }) => {
  if (field === 'package') pkg.version = '1.2.4';
  if (field === 'lock') lock.version = '1.2.4';
  if (field === 'lock root') lock.packages[''].version = '1.2.4';
  if (field === 'plugin') plugin.version = '1.2.4';
  if (field === 'missing lock root') delete lock.packages;
  write(); assert.throws(() => checkReleaseVersion(root, '1.2.3'), /mismatch/);
}));
for (const field of ['package', 'plugin', 'name']) test('reject actual packed ' + field + ' mismatch', () => fixture(({ root, pkg, plugin }) => {
  const packed = path.join(root, 'package'); mkdirSync(packed);
  const archivePkg = { ...pkg }; const archivePlugin = { ...plugin };
  if (field === 'package') archivePkg.version = '1.2.4';
  if (field === 'plugin') archivePlugin.version = '1.2.4';
  if (field === 'name') archivePkg.name = '@test/wrong';
  writeFileSync(path.join(packed, 'package.json'), JSON.stringify(archivePkg));
  writeFileSync(path.join(packed, 'openclaw.plugin.json'), JSON.stringify(archivePlugin));
  execFileSync('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: root });
  const result = spawnSync(process.execPath, [verifier, 'fixture.tgz'], { cwd: root, env: { ...process.env, RELEASE_VERSION: '1.2.3' }, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Packed version.name mismatch/);
}));
