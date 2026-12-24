import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { withWorkflowSchedulerLock } from './workflow-scheduler-lock';

// Reuse only a lock owned by this async call tree, never a process-wide flag.
// Nested executor/approval/same-team handoff calls must not reacquire flock.
// Different-team handoffs acquire that team's nonblocking flock independently.
const held = new AsyncLocalStorage<Map<string, { active: boolean }>>();
export async function withWorkflowBoardTransaction<T>(teamDir: string, fn: () => Promise<T>): Promise<T> {
  const root = await fs.realpath(teamDir);
  if (held.getStore()?.get(root)?.active) return fn();
  return withWorkflowSchedulerLock(root, async () => {
    const lease = { active: true };
    const context = new Map(held.getStore());
    context.set(root, lease);
    try { return await held.run(context, fn); }
    finally { lease.active = false; }
  });
}
