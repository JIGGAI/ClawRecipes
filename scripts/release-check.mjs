import { checkReleaseVersion } from './check-release-version.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
checkReleaseVersion();
const regression = spawnSync(process.execPath, ['--test', 'scripts/release-version-regressions.mjs'], { stdio: 'inherit' });
if (regression.status !== 0) throw new Error('Release version regressions failed');
const temp = mkdtempSync(path.join(tmpdir(), 'release-check-'));
try {
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, NODE_ENV: 'test', NEXT_TELEMETRY_DISABLED: '1', HUSKY: '0' };
  for (const key of Object.keys(env)) if (/^(OPENCLAW_|CLAWDBOT_|MOLTBOT_|ACTIONS_ID_TOKEN_)/.test(key) || /(?:TOKEN|SECRET|PASSWORD|API_KEY)$/.test(key)) delete env[key];
  env.OPENCLAW_STATE_DIR = path.join(temp, '.openclaw');
  env.OPENCLAW_CONFIG_PATH = path.join(env.OPENCLAW_STATE_DIR, 'openclaw.json');
  mkdirSync(env.OPENCLAW_STATE_DIR);
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { defaults: { workspace: path.join(temp, 'workspace') }, list: [{ id: 'main' }] } }));
  const kitchen = JSON.parse(readFileSync('package.json')).name === '@jiggai/kitchen';
  const scripts = ['check:plugin-version', 'lint', kitchen ? 'test:run' : 'test', ...(kitchen ? ['build'] : ['check:bundled-team-recipes']), 'verify:runtime-package'];
  for (const script of scripts) {
    // npm is the reviewed build tool supplied by setup-node / the local toolchain.
    // eslint-disable-next-line sonarjs/no-os-command-from-path
    const result = spawnSync('npm', ['run', script], { env, stdio: 'inherit' });
    if (result.status !== 0) throw new Error('Release gate failed: ' + script);
  }
  const consumer = spawnSync(process.execPath, ['scripts/verify-clean-consumer.mjs'], { env, stdio: 'inherit' });
  if (consumer.status !== 0) throw new Error('Release gate failed: clean consumer smoke');
} finally { rmSync(temp, { recursive: true, force: true }); }
