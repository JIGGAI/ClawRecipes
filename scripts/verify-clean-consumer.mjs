import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const archive = path.resolve(process.argv[2] || pkg.name.replace(/^@/, '').replaceAll('/', '-') + '-' + pkg.version + '.tgz');
const scratch = mkdtempSync(path.join(tmpdir(), 'clean-consumer-'));
try {
  const home = path.join(scratch, 'home'); mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production', HUSKY: '0' };
  env.OPENCLAW_STATE_DIR = path.join(home, '.openclaw');
  env.OPENCLAW_CONFIG_PATH = path.join(env.OPENCLAW_STATE_DIR, 'openclaw.json');
  mkdirSync(env.OPENCLAW_STATE_DIR);
  writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { defaults: { workspace: path.join(home, 'workspace') }, entries: {} } }));
  // Do not execute dependency lifecycle hooks in this static consumer smoke.
  // Native addon execution and real gateway registration remain separate checks.
  // npm is the reviewed toolchain supplied by setup-node / the release operator.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  execFileSync('npm', ['install', '--prefix', scratch, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', archive], { env, cwd: scratch, stdio: 'inherit', timeout: 180000 });
  const packageDir = path.join(scratch, 'node_modules', pkg.name);
  const probe = 'const {createRequire}=await import("node:module"); const {pathToFileURL}=await import("node:url"); const path=await import("node:path"); const root=process.argv[1]; const require=createRequire(path.join(root,"package.json")); const pkg=require("./package.json"); await import(pathToFileURL(path.join(root,pkg.main)).href); if(pkg.name === "@jiggai/kitchen") { const next=require("next"); const app=next({dir:root,dev:false}); try {await app.prepare();} finally {await app.close();} }';
  execFileSync(process.execPath, ['--input-type=module', '-e', probe, packageDir], { env, cwd: scratch, stdio: 'inherit', timeout: 60000 });
  console.log('[clean-consumer] production-only install and packed runtime smoke passed:', pkg.name, pkg.version);
} finally { rmSync(scratch, { recursive: true, force: true }); }
