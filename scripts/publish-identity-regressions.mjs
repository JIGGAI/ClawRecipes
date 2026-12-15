import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { publishIdentity } from './publish-identity.mjs';
test('identity uses an explicit non-secret allowlist', () => {
  const result = publishIdentity({ GITHUB_REPOSITORY: 'owner/repo',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'secret-url', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret-token',
    NPM_ID_TOKEN: 'secret-jwt', NODE_AUTH_TOKEN: 'secret-auth', UNEXPECTED_FIELD: 'secret-extra' });
  assert.equal(result.GITHUB_REPOSITORY, 'owner/repo');
  assert.equal(result.RUNNER_ENVIRONMENT, '(unset)');
  assert.equal(Object.keys(result).length, 15);
  assert(!JSON.stringify(result).includes('secret'));
});
test('publish retains verified archive and HTTP-only diagnostic logging', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  assert(workflow.includes('node --test scripts/publish-identity-regressions.mjs'));
  assert(workflow.includes('node scripts/publish-identity.mjs'));
  assert(workflow.includes('npm publish "${archives[0]}" --access public --provenance --ignore-scripts --loglevel http'));
  assert(!/--loglevel (silly|verbose)|printenv|npm config list/.test(workflow));
});

test('standalone diagnostic prints identity, not credentials', () => {
  const run = spawnSync(process.execPath, [new URL('./publish-identity.mjs', import.meta.url).pathname], {
    encoding: 'utf8', env: { GITHUB_REPOSITORY: 'owner/repo', NPM_ID_TOKEN: 'secret-jwt' },
  });
  assert.equal(run.status, 0);
  assert(run.stdout.includes('owner/repo'));
  assert(!run.stdout.includes('secret'));
});
