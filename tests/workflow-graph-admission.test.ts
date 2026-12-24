import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { enqueueWorkflowRun, runWorkflowOnce, runWorkflowRunnerOnce, executeWorkflowNodes,
  approveWorkflowRun, resumeWorkflowRun, pollWorkflowApprovals, runWorkflowWorkerTick } from '../src/lib/workflows/workflow-runner';
import { withWorkflowSchedulerLock } from '../src/lib/workflows/workflow-scheduler-lock';
import { enqueueTask } from '../src/lib/workflows/workflow-queue';

vi.mock('../src/toolsInvoke', () => ({ toolsInvoke: vi.fn(async () => { throw new Error('Unexpected external tool invocation'); }) }));
const api = { config: {} } as OpenClawPluginApi;
const teamId = 'graph-test';
const graph = { id: 'simple', nodes: [{ id: 'start', kind: 'start' }, { id: 'end', kind: 'end' }] };
let base: string, root: string, previous: string | undefined;
const policy = (dir = root) => fs.writeFile(path.join(dir, 'shared-context', 'ticket-dispatch.json'), JSON.stringify({ version: 1, mode: 'role-pull', concurrency: 2, leaseSeconds: 600 }));
async function writeWorkflow(dir: string, name: string, workflow: unknown) {
  await fs.mkdir(path.join(dir, 'shared-context', 'workflows'), { recursive: true });
  await fs.writeFile(path.join(dir, 'shared-context', 'workflows', name), JSON.stringify(workflow));
}
async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function visit(sub: string) {
    for (const entry of await fs.readdir(sub, { withFileTypes: true })) {
      if (entry.name === '.ticket-board.lock') continue;
      const file = path.join(sub, entry.name);
      if (entry.isDirectory()) await visit(file);
      else files[path.relative(dir, file)] = await fs.readFile(file, 'utf8');
    }
  }
  await visit(dir); return files;
}
beforeEach(async () => {
  previous = process.env.OPENCLAW_WORKSPACE;
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'graph-admission-'));
  process.env.OPENCLAW_WORKSPACE = path.join(base, 'workspace');
  root = path.join(base, 'workspace-' + teamId);
  await writeWorkflow(root, 'simple.json', graph);
});
afterEach(async () => {
  if (previous === undefined) delete process.env.OPENCLAW_WORKSPACE; else process.env.OPENCLAW_WORKSPACE = previous;
  await fs.rm(base, { recursive: true, force: true });
});
const entrypoints: Array<[string, () => Promise<unknown>]> = [
  ['enqueue', () => enqueueWorkflowRun(api, { teamId, workflowFile: 'simple.json' })],
  ['direct run', () => runWorkflowOnce(api, { teamId, workflowFile: 'simple.json' })],
  ['runner once', () => runWorkflowRunnerOnce(api, { teamId })],
  ['approve', () => approveWorkflowRun(api, { teamId, runId: 'fixture', approved: true })],
  ['resume', () => resumeWorkflowRun(api, { teamId, runId: 'fixture' })],
  ['poll approvals', () => pollWorkflowApprovals(api, { teamId })],
  ['node executor', () => executeWorkflowNodes({ api, teamId, teamDir: root, workflow: graph, workflowPath: path.join(root, 'shared-context/workflows/simple.json'), workflowFile: 'simple.json', runId: 'fixture', runLogPath: path.join(root, 'fixture.json'), ticketPath: path.join(root, 'work/backlog/0001-fixture.md'), initialLane: 'backlog' })],
];
describe('public graph admission', () => {
  test.each(entrypoints)('%s rejects role-pull before touching graph state', async (_name, call) => {
    await policy(); const before = await snapshot(root);
    await expect(call()).rejects.toThrow('Role-pull');
    expect(await snapshot(root)).toEqual(before);
  });
  test.each(entrypoints)('%s cannot bypass a held physical board flock even with no policy', async (_name, call) => {
    const before = await snapshot(root);
    await withWorkflowSchedulerLock(root, async () => { await expect(call()).rejects.toThrow('busy'); });
    expect(await snapshot(root)).toEqual(before);
    // Changing mode between calls is re-read inside the next acquired transaction.
    await policy(); await expect(call()).rejects.toThrow('Role-pull');
  });
  test('worker rejects graph queues before advancing cursor or making claims', async () => {
    await policy();
    await enqueueTask(root, teamId + '-dev', { teamId, runId: 'old-graph', nodeId: 'start', kind: 'execute_node' });
    const before = await snapshot(root);
    await expect(runWorkflowWorkerTick(api, { teamId, agentId: teamId + '-dev', workerId: 'caller-label' })).rejects.toThrow('Graph');
    expect(await snapshot(root)).toEqual(before);
  });
  test('worker respects physical flock before any queue or handoff mutation', async () => {
    const before = await snapshot(root);
    await withWorkflowSchedulerLock(root, async () => {
      await expect(runWorkflowWorkerTick(api, { teamId, agentId: teamId + '-dev', workerId: 'caller-label' })).rejects.toThrow('busy');
    });
    expect(await snapshot(root)).toEqual(before);
  });
  test('direct run and its nested executor reuse their lock without recursion', async () => {
    expect((await runWorkflowOnce(api, { teamId, workflowFile: 'simple.json' })).status).toBe('completed');
  });
  test('approval polling and its nested resume reuse their lock without recursion', async () => {
    const run = await enqueueWorkflowRun(api, { teamId, workflowFile: 'simple.json' });
    const runDir = path.dirname(run.runLogPath);
    await fs.writeFile(path.join(runDir, 'approvals/approval.json'), JSON.stringify({ runId: run.runId, status: 'approved' }));
    // A completed graph is a legitimate resume no-op, including poll bookkeeping.
    const record = JSON.parse(await fs.readFile(run.runLogPath, 'utf8')); record.status = 'completed';
    await fs.writeFile(run.runLogPath, JSON.stringify(record));
    const result = await pollWorkflowApprovals(api, { teamId });
    expect(result.resumed).toBe(1);
    expect(JSON.parse(await fs.readFile(path.join(runDir, 'approvals/approval.json'), 'utf8')).resumedStatus).toBe('completed');
  });
  test.each(['role-pull', 'locked', 'legacy', 'same-team'])('worker handoff checks target admission: %s', async mode => {
    const targetId = mode === 'same-team' ? teamId : 'target-team';
    const target = path.join(base, 'workspace-' + targetId);
    await writeWorkflow(target, 'target.json', graph);
    await writeWorkflow(root, 'source.json', { id: 'source', nodes: [{ id: 'send', kind: 'handoff', assignedTo: { agentId: teamId + '-dev' }, config: { targetTeamId: targetId, targetWorkflowId: 'target' } }] });
    const source = await enqueueWorkflowRun(api, { teamId, workflowFile: 'source.json' });
    await runWorkflowRunnerOnce(api, { teamId, runId: source.runId });
    if (mode === 'role-pull') await policy(target);
    const before = await snapshot(target);
    const work = () => runWorkflowWorkerTick(api, { teamId, agentId: teamId + '-dev' });
    if (mode === 'locked') {
      await withWorkflowSchedulerLock(target, async () => { await expect(work()).rejects.toThrow('busy'); });
      expect(await snapshot(target)).toEqual(before);
    } else if (mode === 'role-pull') {
      await expect(work()).rejects.toThrow('Role-pull');
      expect(await snapshot(target)).toEqual(before);
    } else {
      await work();
      const ids = await fs.readdir(path.join(target, 'shared-context/workflow-runs'));
      const records = await Promise.all(ids.map(async id => JSON.parse(await fs.readFile(path.join(target, 'shared-context/workflow-runs', id, 'run.json'), 'utf8'))));
      expect(records.filter(r => r.trigger.kind === 'handoff')).toHaveLength(1);
    }
  });
});
