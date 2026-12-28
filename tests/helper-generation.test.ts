import { beforeEach, afterEach, test, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { HELPER_INSTALL_PYTHON, HELPER_LAUNCHER, HELPER_SCAFFOLD_PYTHON } from '../src/lib/helper-generation';
import { bundledHelperFiles, handleHelperInstall } from '../src/handlers/helper-install';
import { handleTicketService } from '../src/lib/ticket-service';
import { withWorkflowSchedulerLock } from '../src/lib/workflows/workflow-scheduler-lock';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
const execute = promisify(execFile);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
let base: string, root: string, api: OpenClawPluginApi;
const children: ChildProcessWithoutNullStreams[] = [];
const fixture = (version: string) => ({
  'operational_policy.py': 'VERSION = ' + JSON.stringify(version) + '\n',
  'ticket-transition.py': 'from operational_policy import VERSION\ndef transition_locked(*args, **kwargs): return VERSION\ndef reconcile_locked(root): return VERSION\ndef main():\n    print(VERSION)\n    return 0\n',
});
const initial = { operation: 'install', expectedRevision: null, expectedLauncherSha256: null };
const next = (receipt: Record<string, unknown>, operation = 'install') => ({ operation, expectedRevision: receipt.revision, expectedLauncherSha256: receipt.launcherSha256 });
async function command(request: Record<string, unknown>, bundle = fixture('one'), prefix = '') {
  const r = await execute('python3', ['-c', prefix + HELPER_INSTALL_PYTHON, root, JSON.stringify(request), JSON.stringify(bundle)], { timeout: 5000 });
  return JSON.parse(r.stdout);
}
async function held(code: string, args = [root]) {
  const child = spawn('python3', ['-u', '-c', code, ...args]); children.push(child);
  let out = ''; let err = '';
  child.stderr.on('data', data => { err += data; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fixture handshake timed out: ' + err)), 4000);
    child.stdout.on('data', data => { out += data; if (out.includes('READY')) { clearTimeout(timer); resolve(); } });
    child.once('error', reject);
    child.once('exit', () => { clearTimeout(timer); if (!out.includes('READY')) reject(new Error(err)); });
  });
  return child;
}
async function release(child: ChildProcessWithoutNullStreams) { const done = once(child, 'exit'); child.stdin.end(); await done; }
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'helper-generation-')); root = path.join(base, 'workspace-fixture');
  await fs.mkdir(root);
  api = { rootDir: process.cwd(), config: { agents: { defaults: { workspace: path.join(base, 'workspace') } } }, runtime: { system: { runCommandWithTimeout: async (argv: string[], opts: { cwd: string; timeoutMs: number }) => {
    try { return { ...await execute(argv[0], argv.slice(1), { cwd: opts.cwd, timeout: opts.timeoutMs }), code: 0 }; }
    catch (e) { const r = e as { code: number; stdout: string; stderr: string }; return { code: r.code, stdout: r.stdout, stderr: r.stderr }; }
  } } } } as unknown as OpenClawPluginApi;
});
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { const done = once(c, 'exit'); c.kill(); await done; }
  await fs.rm(base, { recursive: true, force: true });
});

test('initial inspect is read only; complete generation publication returns exact digests', async () => {
  expect(await command({ operation: 'inspect' })).toMatchObject({ managed: false, healthy: true, state: 'unprovisioned', revision: null, root });
  expect(await fs.readdir(root)).toEqual([]);
  await fs.writeFile(path.join(root, 'HEARTBEAT.md'), 'preserved hold');
  const r = await command(initial);
  expect(r.files['operational_policy.py']).toBe(hash(fixture('one')['operational_policy.py']));
  expect(r.launcherSha256).toBe(hash(HELPER_LAUNCHER));
  expect(await fs.readFile(path.join(root, 'scripts/ticket-transition.py'), 'utf8')).toBe(HELPER_LAUNCHER);
  expect(await fs.readFile(path.join(root, 'HEARTBEAT.md'), 'utf8')).toBe('preserved hold');
  expect((await execute('python3', [path.join(root, 'scripts/ticket-transition.py')])).stdout.trim()).toBe('one');
});

test('unmanaged legacy helper is refused before any write even with its correct digest', async () => {
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.writeFile(path.join(root, 'scripts/ticket-transition.py'), '# legacy fixture\n');
  await expect(command({ ...initial, expectedLauncherSha256: hash('# legacy fixture\n') })).rejects.toThrow('LEGACY_READERS_UNFENCED');
  expect(await fs.readdir(path.join(root, 'scripts'))).toEqual(['ticket-transition.py']);
});

test('standalone dependency is refused rather than adopted into managed generation', async () => {
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.writeFile(path.join(root, 'scripts/operational_policy.py'), '# old dependency');
  await expect(command(initial)).rejects.toThrow('LEGACY_READERS_UNFENCED');
  expect(await fs.readdir(root)).toEqual(['scripts']);
});

test('stale revision and missing expectations preserve the current generation', async () => {
  const r = await command(initial);
  await expect(command(initial, fixture('two'))).rejects.toThrow('CONFLICT');
  await expect(command({ operation: 'install' })).rejects.toThrow('CONFLICT');
  expect((await command({ operation: 'inspect' })).revision).toBe(r.revision);
});

test('incomplete and malformed bundles do not publish', async () => {
  const r = await command(initial);
  await expect(command(next(r), { 'ticket-transition.py': 'broken', 'operational_policy.py': '' })).rejects.toThrow('Incomplete');
  await expect(command(next(r), { ...fixture('two'), 'ticket-transition.py': 'def main(:' })).rejects.toThrow();
  expect((await command({ operation: 'inspect' })).revision).toBe(r.revision);
});

test('old admitted mock consumer pins both modules and blocks upgrade until exit', async () => {
  const r = await command(initial);
  const child = await held('import runpy,sys\nfrom pathlib import Path\nm=runpy.run_path(str(Path(sys.argv[1])/"scripts/ticket-transition.py"))\nassert m["transition_locked"]()=="one"\nprint("READY",flush=True)\nsys.stdin.read()\nassert m["reconcile_locked"](None)=="one"');
  await expect(command(next(r), fixture('two'))).rejects.toThrow('HELPER_BUSY');
  await release(child);
  const upgraded = await command(next(r), fixture('two'));
  expect(upgraded.generation).not.toBe(r.generation);
  expect((await execute('python3', [path.join(root, 'scripts/ticket-transition.py')])).stdout.trim()).toBe('two');
});

test('closed admission refuses a new mock reader before executing either module', async () => {
  await command(initial);
  const child = await held('import os,fcntl,sys\nfrom pathlib import Path\np=Path(sys.argv[1])/"scripts/.ticket-helper/admission.lock"\nf=os.open(p,os.O_RDWR)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("READY",flush=True)\nsys.stdin.read()');
  await expect(execute('python3', [path.join(root, 'scripts/ticket-transition.py')])).rejects.toThrow('HELPER_BUSY');
  const entries = await fs.readdir(path.join(root, 'scripts/.ticket-helper'));
  expect(entries.some(name => name.startsWith('used-'))).toBe(false);
  await release(child);
});

test('board holder causes bounded busy without stealing or recreating its lock', async () => {
  const r = await command(initial); const lock = path.join(root, 'shared-context/.ticket-board.lock');
  const before = await fs.stat(lock);
  const child = await held('import os,fcntl,sys\nfrom pathlib import Path\nf=os.open(Path(sys.argv[1])/"shared-context/.ticket-board.lock",os.O_RDWR)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("READY",flush=True)\nsys.stdin.read()');
  await expect(command(next(r), fixture('two'))).rejects.toThrow('HELPER_BUSY');
  expect((await fs.stat(lock)).ino).toBe(before.ino);
  await release(child);
});

test('rollback restores an unused generation but refuses after any new-reader use', async () => {
  const one = await command(initial); const two = await command(next(one), fixture('two'));
  const back = await command(next(two, 'rollback')); expect(back.generation).toBe(one.generation);
  const again = await command(next(back), fixture('two'));
  await execute('python3', [path.join(root, 'scripts/ticket-transition.py')]);
  await expect(command(next(again, 'rollback'))).rejects.toThrow('GENERATION_USED');
  expect((await command({ operation: 'inspect' })).revision).toBe(again.revision);
});

test('pending recovery journal is preserved and never reconciled by installer', async () => {
  const r = await command(initial); const journal = path.join(root, 'shared-context/.ticket-transition-journal.json');
  await fs.writeFile(journal, 'fixture pending recovery');
  await expect(command(next(r), fixture('two'))).rejects.toThrow('RECOVERY_REQUIRED');
  expect(await fs.readFile(journal, 'utf8')).toBe('fixture pending recovery');
});

test('pre-publication IO failure leaves prior pointer; post-publication failure is inspectable', async () => {
  const r = await command(initial);
  const before = 'import os\n_original=os.replace\ndef _fault(a,b):\n    if str(b).endswith("current.json"): raise OSError("fixture publication failure")\n    return _original(a,b)\nos.replace=_fault\n';
  await expect(command(next(r), fixture('two'), before)).rejects.toThrow('fixture publication failure');
  expect((await command({ operation: 'inspect' })).revision).toBe(r.revision);
  const after = 'import os\n_original=os.replace\ndef _fault(a,b):\n    _original(a,b)\n    if str(b).endswith("current.json"): raise OSError("fixture receipt loss")\nos.replace=_fault\n';
  await expect(command(next(r), fixture('two'), after)).rejects.toThrow('fixture receipt loss');
  const observed = await command({ operation: 'inspect' });
  expect(observed.revision).not.toBe(r.revision);
  await expect(command(next(r), fixture('two'))).rejects.toThrow('CONFLICT');
});

test('bundled release installs via supported runtime; CLI, ticket service and graph readers work', async () => {
  const installed = await handleHelperInstall(api, { teamId: 'fixture', requestJson: JSON.stringify(initial) });
  const bundle = await bundledHelperFiles(process.cwd(), 'fixture');
  expect(installed.root).toBe(root);
  expect(installed.files['ticket-transition.py']).toBe(hash(bundle['ticket-transition.py']));
  const service = (request: Record<string, unknown>) => handleTicketService(api, { teamId: 'fixture', contract: 'ticket-mutation-v1', requestJson: JSON.stringify(request) });
  expect(await service({ operation: 'capabilities' })).toMatchObject({ ok: true, guardedDone: true });
  const created = await service({ operation: 'create', path: 'work/backlog/0001-fixture.md', expectedRevision: null, content: '# Fixture\nOwner: lead\nStatus: backlog\n' });
  expect(created.path).toBe('work/backlog/0001-fixture.md');
  await execute('python3', [path.join(root, 'scripts/ticket-transition.py'), '--ticket', '0001', '--to-lane', 'backlog', '--owner', 'dev']);
  expect((await service({ operation: 'read', path: created.path })).content).toContain('Owner: dev');
  await withWorkflowSchedulerLock(root, async () => { expect(await fs.readFile(path.join(root, created.path), 'utf8')).toContain('# Fixture'); });
  expect((await execute('python3', [path.join(root, 'scripts/ticket-transition.py'), '--help'])).stdout).toContain('--expected-revision');
  expect(await fs.readdir(root)).not.toContain('roles');
  await expect(fs.stat(path.join(root, 'shared-context/ticket-dispatch.json'))).rejects.toThrow();
});

// Ordinary guard contract: no overwrite attempt is executed.
test('managed generation artifacts cannot be overwritten by recipe scaffolding', async () => {
  const { writeFileSafely } = await import('../src/lib/fs-utils');
  const r = await command(initial);
  for (const name of ['scripts/ticket-transition.py', 'scripts/operational_policy.py', 'scripts/.ticket-helper/current.json']) {
    await expect(writeFileSafely(path.join(root, name), 'new scaffold text', 'overwrite')).rejects.toThrow('helper-install');
  }
  expect((await command({ operation: 'inspect' })).revision).toBe(r.revision);
  await expect(writeFileSafely(path.join(root, 'scripts/operational_policy.py'), 'mutable companion', 'createOnly')).resolves.toEqual({ wrote: false, reason: 'exists' });
  await expect(fs.stat(path.join(root, 'scripts/operational_policy.py'))).rejects.toThrow();
  await expect(writeFileSafely(path.join(root, 'notes.md'), 'note', 'createOnly')).resolves.toEqual({ wrote: true, reason: 'ok' });
});

test('undeclared dependency refuses publication without executing candidate imports', async () => {
  const r = await command(initial);
  const bundle = fixture('two');
  bundle['operational_policy.py'] = 'import fixture_missing_module' + String.fromCharCode(10);
  await expect(command(next(r), bundle)).rejects.toThrow('Undeclared helper dependency');
  expect((await command({ operation: 'inspect' })).revision).toBe(r.revision);
});

test('two managed team consumers in one process keep their lazy dependency imports pinned', async () => {
  const lazy = (version: string) => ({ ...fixture(version), 'ticket-transition.py': 'def transition_locked(*a, **k):\n    from operational_policy import VERSION\n    return VERSION\ndef reconcile_locked(root): return transition_locked()\ndef main(): return 0\n' });
  await command(initial, lazy('one'));
  const first = root; root = path.join(base, 'workspace-second'); await fs.mkdir(root);
  await command(initial, lazy('two'));
  const script = 'import runpy,sys\na=runpy.run_path(sys.argv[1])\nb=runpy.run_path(sys.argv[2])\nassert a["transition_locked"]()=="one"\nassert b["transition_locked"]()=="two"\nprint("pinned")';
  expect((await execute('python3', ['-c', script, path.join(first, 'scripts/ticket-transition.py'), path.join(root, 'scripts/ticket-transition.py')])).stdout.trim()).toBe('pinned');
});

test('interrupted first publication cannot import partial code and resumes from inspected digests', async () => {
  const fault = 'import os\n_original=os.replace\ndef _fault(a,b):\n    if str(b).endswith("scripts/ticket-transition.py"): raise OSError("fixture launcher publication failure")\n    return _original(a,b)\nos.replace=_fault\n';
  await expect(command(initial, fixture('one'), fault)).rejects.toThrow('fixture launcher publication failure');
  const state = await command({ operation: 'inspect' });
  expect(state).toMatchObject({ managed: false, healthy: false, state: 'incomplete-publication' }); expect(state.launcherSha256).toBeNull(); expect(state.revision).toMatch(/^[a-f0-9]{64}$/);
  await expect(command(initial)).rejects.toThrow('CONFLICT');
  const recovered = await command(next(state));
  expect(recovered.launcherSha256).toBe(hash(HELPER_LAUNCHER));
  expect((await execute('python3', [path.join(root, 'scripts/ticket-transition.py')])).stdout.trim()).toBe('one');
});

test.each(['scripts/.ticket-helper/admission.lock', 'shared-context/.ticket-board.lock'])('missing managed lock %s is not silently recreated', async name => {
  const installed = await command(initial);
  await fs.unlink(path.join(root, name));
  await expect(command(next(installed), fixture('two'))).rejects.toThrow();
  await expect(fs.stat(path.join(root, name))).rejects.toThrow();
  expect((await command({ operation: 'inspect' })).revision).toBe(installed.revision);
});

test('same-release install and receipt retry preserve revision, activation and useful rollback', async () => {
  const one = await command(initial); const two = await command(next(one), fixture('two'));
  const pointer = path.join(root, 'scripts/.ticket-helper/current.json');
  const before = await fs.readFile(pointer, 'utf8');
  const again = await command(next(two), fixture('two'));
  expect(again).toMatchObject({ unchanged: true, revision: two.revision });
  expect(await command(next(two), fixture('two'))).toEqual(again);
  expect(await fs.readFile(pointer, 'utf8')).toBe(before);
  expect((await command(next(again, 'rollback'))).generation).toBe(one.generation);
});

test('same-release install does not refresh a used activation', async () => {
  const one = await command(initial); const two = await command(next(one), fixture('two'));
  await execute('python3', [path.join(root, 'scripts/ticket-transition.py')]);
  expect(await command(next(two), fixture('two'))).toMatchObject({ unchanged: true, revision: two.revision });
  await expect(command(next(two, 'rollback'))).rejects.toThrow('GENERATION_USED');
});

test.each([null, '', '{', '[]'])('inspection diagnoses missing or invalid pointer %j with exact byte revision', async data => {
  await command(initial);
  const pointer = path.join(root, 'scripts/.ticket-helper/current.json');
  if (data === null) await fs.unlink(pointer); else await fs.writeFile(pointer, data);
  expect(await command({ operation: 'inspect' })).toMatchObject({
    healthy: false, managed: false, state: 'recovery-required',
    revision: data === null ? null : hash(data), rollbackTarget: { available: false },
  });
});

test('inspection reports retained rollback closure availability separately from current health', async () => {
  const one = await command(initial); await command(next(one), fixture('two'));
  expect(await command({ operation: 'inspect' })).toMatchObject({ state: 'managed', healthy: true, rollbackTarget: { available: true, generation: one.generation } });
  const retained = path.join(root, 'scripts/.ticket-helper/generations', one.generation);
  await fs.rename(retained, retained + '-fixture-unavailable');
  expect(await command({ operation: 'inspect' })).toMatchObject({ state: 'managed', healthy: true, rollbackTarget: { available: false } });
});

const syncAudit = String.raw`import os, sys
from pathlib import Path
_events=[]
_sync=os.fsync
_replace=os.replace
_fixture_root=Path(sys.argv[1])
def _audit(fd):
    _events.append(os.readlink('/proc/self/fd/'+str(fd)))
    return _sync(fd)
def _publish(a,b):
    if str(b).endswith('/current.json'):
        required=['scripts', '.', 'scripts/.ticket-helper', 'scripts', 'scripts/.ticket-helper/admission.lock', 'scripts/.ticket-helper', 'shared-context', '.', 'shared-context/.ticket-board.lock', 'shared-context', 'scripts/.ticket-helper/generations', 'scripts/.ticket-helper']
        cursor=0
        for relative in required:
            cursor=_events.index(str(_fixture_root/relative),cursor)+1
    return _replace(a,b)
os.fsync=_audit
os.replace=_publish
`;
test('first publication syncs directory chain and permanent locks in dependency order', async () => {
  expect(await command(initial, fixture('one'), syncAudit)).toMatchObject({ ok: true });
});

test.each(['.', 'scripts', 'scripts/.ticket-helper', 'scripts/.ticket-helper/admission.lock', 'shared-context', 'shared-context/.ticket-board.lock', 'scripts/.ticket-helper/generations'])('first initialization refuses fsync failure at %s before publication and retries durably', async relative => {
  const prefix = 'import os\n_sync=os.fsync\ndef _fault(fd):\n    if os.readlink("/proc/self/fd/"+str(fd)) == ' + JSON.stringify(path.join(root, relative)) + ': raise OSError("fixture required sync failure")\n    return _sync(fd)\nos.fsync=_fault\n';
  await expect(command(initial, fixture('one'), prefix)).rejects.toThrow('fixture required sync failure');
  await expect(fs.stat(path.join(root, 'scripts/.ticket-helper/current.json'))).rejects.toThrow();
  await expect(fs.stat(path.join(root, 'scripts/ticket-transition.py'))).rejects.toThrow();
  expect(await command(initial, fixture('one'), syncAudit)).toMatchObject({ ok: true });
});

test('scaffold admitted first holds shared provisioning exclusion through its write', async () => {
  const { writeFileSafely } = await import('../src/lib/fs-utils');
  const prefix = String.raw`import sys
_original_input=sys.stdin
class FixtureInput:
    @property
    def buffer(self): return self
    def read(self):
        print('READY',flush=True)
        _original_input.read()
        return b'# legacy scaffold fixture'
sys.stdin=FixtureInput()
`;
  const child = await held(prefix + HELPER_SCAFFOLD_PYTHON, [path.join(root, 'scripts/ticket-transition.py'), 'createOnly']);
  await expect(command(initial)).rejects.toThrow('HELPER_BUSY');
  await release(child);
  await expect(command({ ...initial, expectedLauncherSha256: hash('# legacy scaffold fixture') })).rejects.toThrow('LEGACY_READERS_UNFENCED');
  expect(await writeFileSafely(path.join(root, 'scripts/ticket-transition.py'), 'not written', 'createOnly')).toEqual({ wrote: false, reason: 'exists' });
});

test('installer admitted first excludes scaffold through publication, then scaffold preserves managed artifacts', async () => {
  const { writeFileSafely } = await import('../src/lib/fs-utils');
  const prefix = String.raw`import os,sys
_replace=os.replace
def _pause(a,b):
    if str(b).endswith('/current.json'):
        print('READY',flush=True)
        sys.stdin.read()
    return _replace(a,b)
os.replace=_pause
`;
  const child = await held(prefix + HELPER_INSTALL_PYTHON, [root, JSON.stringify(initial), JSON.stringify(fixture('one'))]);
  await expect(writeFileSafely(path.join(root, 'scripts/operational_policy.py'), '# scaffold fixture', 'createOnly')).rejects.toThrow('HELPER_BUSY');
  await release(child);
  expect(await writeFileSafely(path.join(root, 'scripts/operational_policy.py'), '# scaffold fixture', 'createOnly')).toEqual({ wrote: false, reason: 'exists' });
  expect(await command({ operation: 'inspect' })).toMatchObject({ healthy: true, managed: true });
});

test('coordinated legacy scaffold preserves executable mode and creates its companion', async () => {
  const { writeFileSafely } = await import('../src/lib/fs-utils');
  const transition = path.join(root, 'scripts/ticket-transition.py');
  expect(await writeFileSafely(transition, '# legacy fixture one', 'createOnly')).toEqual({ wrote: true, reason: 'ok' });
  await fs.chmod(transition, 0o750);
  expect(await writeFileSafely(transition, '# legacy fixture two', 'overwrite')).toEqual({ wrote: true, reason: 'ok' });
  expect((await fs.stat(transition)).mode & 0o777).toBe(0o750);
  expect(await fs.readFile(transition, 'utf8')).toBe('# legacy fixture two');
  expect(await writeFileSafely(path.join(root, 'scripts/operational_policy.py'), '# companion fixture', 'createOnly')).toEqual({ wrote: true, reason: 'ok' });
});

test('scaffold does not recreate an established missing admission lock', async () => {
  const { writeFileSafely } = await import('../src/lib/fs-utils');
  await command(initial);
  const lock = path.join(root, 'scripts/.ticket-helper/admission.lock');
  await fs.unlink(lock);
  await expect(writeFileSafely(path.join(root, 'scripts/operational_policy.py'), '# fixture', 'createOnly')).rejects.toThrow();
  await expect(fs.stat(lock)).rejects.toThrow();
});
