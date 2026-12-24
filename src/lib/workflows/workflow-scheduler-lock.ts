import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Use the SAME advisory flock as ticket-transition.py and ticket-service. Python
// owns the lock while its stdin pipe is open; parent crash closes the pipe and the
// kernel releases the lock. No TTL stealing, shell command, or message transport.
const LOCK_HELPER = String.raw`import fcntl, os, sys, runpy
from pathlib import Path
sys.dont_write_bytecode = True
p = sys.argv[1]
fd = os.open(p, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(73)
root = Path(p).parent.parent
helper = root / "scripts" / "ticket-transition.py"
flow = root / "shared-context" / "ticket-flow.json"
journal = root / "shared-context" / ".ticket-transition-journal.json"
if os.path.lexists(helper) or os.path.lexists(flow) or os.path.lexists(journal):
    if helper.is_symlink() or helper.parent.is_symlink() or not helper.is_file():
        raise RuntimeError("Guarded board recovery helper unavailable")
    sys.path.insert(0, str(helper.parent))
    reconcile = runpy.run_path(str(helper)).get("reconcile_locked")
    if not callable(reconcile): raise RuntimeError("Guarded board recovery capability unavailable")
    reconcile(root)
print("locked", flush=True)
sys.stdin.buffer.read()
os.close(fd)
`;

export async function withWorkflowSchedulerLock<T>(teamDir: string, fn: () => Promise<T>): Promise<T> {
  const root = await fs.realpath(teamDir);
  const dir = path.join(root, 'shared-context');
  await fs.mkdir(dir, { recursive: true });
  if ((await fs.lstat(dir)).isSymbolicLink()) throw new Error('Shared-context symlink is not allowed');
  const lock = path.join(dir, '.ticket-board.lock');
  const child = spawn('python3', ['-u', '-c', LOCK_HELPER, lock], { stdio: ['pipe','pipe','pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += String(chunk).slice(0,4096); });
  const exited = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  // Attach rejection handling immediately so spawn failure cannot become unhandled.
  void exited.catch(() => undefined);
  try {
    await new Promise<void>((resolve, reject) => {
      let text = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { text += chunk; if (text.includes('locked\n')) resolve(); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(code === 73 ? 'Workflow scheduler busy: shared ticket board lock' : 'Ticket board lock failed: ' + stderr)));
    });
    const result = await fn();
    if (child.exitCode !== null) throw new Error('Ticket board lock holder exited during operation');
    return result;
  } finally {
    child.stdin.end();
    await exited;
  }
}
