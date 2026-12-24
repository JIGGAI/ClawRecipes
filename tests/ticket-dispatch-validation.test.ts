import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { runWorkflowRunnerTick } from '../src/lib/workflows/workflow-tick';
import { runWorkflowWorkerTick } from '../src/lib/workflows/workflow-worker';
import { claimTicketDispatch, recordTicketDispatchResult, ticketDispatchPolicy } from '../src/lib/workflows/ticket-dispatch';
import type { QueueTask } from '../src/lib/workflows/workflow-queue';

const api = { config: {} } as OpenClawPluginApi;
const teamId = 'typed-test';
let root: string, base: string, previous: string | undefined;
const tick = () => runWorkflowRunnerTick(api, { teamId });
const worker = () => runWorkflowWorkerTick(api, { teamId, agentId: teamId + '-dev', workerId: 'caller-provided-label' });
async function fixture() {
  const file = path.join(root, 'work/in-progress/0001-fixture.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, ['Owner: dev', 'Status: in-progress', 'Actionability: active', 'Dispatch: ready', 'Dispatch Revision: v1', 'Dispatch Scope: source only', 'Dispatch Gate: ready', 'Dispatch Dependencies: none', 'Dispatch Approval: not-required'].join('\n'));
  await tick();
  const [runId] = await fs.readdir(path.join(root, 'shared-context/workflow-runs'));
  const runPath = path.join(root, 'shared-context/workflow-runs', runId, 'run.json');
  return { runId, runPath };
}
beforeEach(async () => {
  previous = process.env.OPENCLAW_WORKSPACE;
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'dispatch-validation-'));
  process.env.OPENCLAW_WORKSPACE = path.join(base, 'workspace');
  root = path.join(base, 'workspace-' + teamId);
  await fs.mkdir(path.join(root, 'shared-context'), { recursive: true });
  await fs.writeFile(path.join(root, 'shared-context/ticket-dispatch.json'), JSON.stringify({ version: 1, mode: 'role-pull', concurrency: 2, leaseSeconds: 600 }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.OPENCLAW_WORKSPACE; else process.env.OPENCLAW_WORKSPACE = previous;
  await fs.rm(base, { recursive: true, force: true });
});
const malformed: Array<[string, unknown]> = [
  ['runId', '../unexpected'], ['runId', 'ticket-' + '0'.repeat(32)],
  ['teamId', 'other-team'], ['kind', 'graph'], ['status', 'unknown'],
  ['ticket', null], ['ticket.number', '0002'], ['ticket.revision', 'v2'],
  ['ticket.revision', '../revision'], ['ticket.file', 'work/testing/0001-fixture.md'],
  ['ticket.file', '../outside.md'], ['ticket.owner', 'devops'], ['agentId', teamId + '-dev-2'],
  ['ticket.scope', null], ['ticket.eligible', false], ['ticket.fingerprint', 'bad'],
  ['ticket.dependencies', {}], ['ticket.dependencies', [123]], ['ticket.lane', 'done'],
  ['workflow', null], ['workflow.id', 'other'], ['trigger', []], ['trigger.kind', 'graph'],
  ['trigger.at', 'not-time'], ['events', {}], ['events', []], ['events', [null]],
  ['events', [{ ts: '2026-01-01T00:00:00Z', type: 12 }]],
  ['createdAt', 'not-time'], ['updatedAt', '2026-02-30T00:00:00Z'],
];
function mutate(record: Record<string, any>, dotted: string, value: unknown) {
  const parts = dotted.split('.');
  if (parts.length === 1) record[parts[0]] = value;
  else record[parts[0]][parts[1]] = value;
}
for (const entry of ['tick', 'claim', 'result'] as const) {
  describe('complete persisted validation on ' + entry, () => {
    test.each(malformed)('rejects malformed %s (%j) without changing persisted state', async (key, value) => {
      const { runId, runPath } = await fixture();
      let claimToken = '';
      if (entry === 'result') {
        const picked = await worker();
        if (!('pickup' in picked) || !picked.pickup) throw new Error('Expected pickup');
        claimToken = picked.pickup.claimToken;
      }
      const record = JSON.parse(await fs.readFile(runPath, 'utf8'));
      mutate(record, key, value);
      const invalid = JSON.stringify(record); await fs.writeFile(runPath, invalid);
      const task: QueueTask = { id: 'test-task', ts: new Date().toISOString(), teamId, runId, nodeId: 'ticket-pickup', kind: 'ticket_pickup' };
      const call = entry === 'tick' ? tick() : entry === 'claim' ? claimTicketDispatch(root, teamId + '-dev', task, 'caller-label') : recordTicketDispatchResult(api, { teamId, runId, claimToken, outcome: 'completed', evidence: 'fixture' });
      await expect(call).rejects.toThrow();
      expect(await fs.readFile(runPath, 'utf8')).toBe(invalid);
      expect((await fs.readdir(path.join(root, 'shared-context/workflow-runs')))).toEqual([runId]);
      await expect(fs.lstat(path.join(root, 'shared-context/unexpected'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
}
test.each([
  ['expiresAt', 'garbage'], ['expiresAt', null], ['expiresAt', '2026-02-30T00:00:00Z'],
  ['claimToken', 'invalid'], ['workerId', ''], ['workerId', 12],
])('malformed claim authority %s (%j) rejects renewal AND terminal acknowledgment', async (key, value) => {
  const { runId, runPath } = await fixture();
  const picked = await worker();
  if (!('pickup' in picked) || !picked.pickup) throw new Error('Expected pickup');
  const r = JSON.parse(await fs.readFile(runPath, 'utf8')); r[key as string] = value;
  const invalid = JSON.stringify(r); await fs.writeFile(runPath, invalid);
  for (const outcome of ['renew', 'blocked']) {
    await expect(recordTicketDispatchResult(api, { teamId, runId, claimToken: picked.pickup.claimToken, outcome, evidence: 'fixture' })).rejects.toThrow('lease');
    expect(await fs.readFile(runPath, 'utf8')).toBe(invalid);
  }
});
test.each(['backlog', 'in-progress', 'testing', 'done'])('rejects a dangling %s lane symlink even on terminal result', async lane => {
  const { runId } = await fixture(); const picked = await worker();
  if (!('pickup' in picked) || !picked.pickup) throw new Error('Expected pickup');
  const lanePath = path.join(root, 'work', lane);
  if (lane === 'in-progress') await fs.rename(lanePath, lanePath + '-original');
  await fs.symlink(path.join(root, 'missing-lane'), lanePath);
  await expect(recordTicketDispatchResult(api, { teamId, runId, claimToken: picked.pickup.claimToken, outcome: 'blocked', evidence: 'fixture' })).rejects.toThrow('symlink');
});
test('policy disappearing after lstat does not become legacy opt-out', async () => {
  const original = fs.readFile.bind(fs);
  vi.spyOn(fs, 'readFile').mockImplementation((...args: any[]) => {
    if (String(args[0]).endsWith('ticket-dispatch.json')) return Promise.reject(Object.assign(new Error('removed after inspection'), { code: 'ENOENT' }));
    return (original as any)(...args);
  });
  await expect(ticketDispatchPolicy(root)).rejects.toThrow('removed after inspection');
});
test('valid but different admitted snapshot fields cannot change pickup scope or path', async () => {
  const { runPath } = await fixture();
  const r = JSON.parse(await fs.readFile(runPath, 'utf8'));
  r.ticket.file = 'work/in-progress/0001-other.md'; r.ticket.scope = 'changed scope';
  await fs.writeFile(runPath, JSON.stringify(r));
  expect(await worker()).not.toHaveProperty('pickup');
  expect(JSON.parse(await fs.readFile(runPath, 'utf8')).status).toBe('cancelled');
});
test('ordinary expired claim remains terminal-only even without reconciliation tick', async () => {
  const { runId, runPath } = await fixture(); const picked = await worker();
  if (!('pickup' in picked) || !picked.pickup) throw new Error('Expected pickup');
  const r = JSON.parse(await fs.readFile(runPath, 'utf8')); r.expiresAt = '2020-01-01T00:00:00Z';
  await fs.writeFile(runPath, JSON.stringify(r));
  await expect(recordTicketDispatchResult(api, { teamId, runId, claimToken: picked.pickup.claimToken, outcome: 'renew', evidence: 'fixture' })).rejects.toThrow('Expired');
  expect((await recordTicketDispatchResult(api, { teamId, runId, claimToken: picked.pickup.claimToken, outcome: 'failed', evidence: 'Original worker stopped' })).status).toBe('failed');
});
