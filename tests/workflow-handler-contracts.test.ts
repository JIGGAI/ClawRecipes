import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import * as handlers from '../src/handlers/workflows';
import * as runner from '../src/lib/workflows/workflow-runner';
import { cleanupQueues } from '../src/lib/workflows/workflow-queue';

// Test CLI argument forwarding, never start the real runner or worker.
vi.mock('../src/lib/workflows/workflow-runner', () => ({
  enqueueWorkflowRun: vi.fn(), runWorkflowRunnerOnce: vi.fn(),
  runWorkflowRunnerTick: vi.fn(), runWorkflowWorkerTick: vi.fn(),
  approveWorkflowRun: vi.fn(), resumeWorkflowRun: vi.fn(), pollWorkflowApprovals: vi.fn(),
}));
vi.mock('../src/lib/workflows/workflow-queue', () => ({ cleanupQueues: vi.fn() }));

const api = { config: { agents: { defaults: { workspace: '/fixture/workspace' } } } } as OpenClawPluginApi;
const receipt = { ok: true, runId: 'fixture-run' };

beforeEach(() => {
  vi.resetAllMocks();
  for (const fn of Object.values(runner)) vi.mocked(fn).mockResolvedValue(receipt as never);
  vi.mocked(cleanupQueues).mockResolvedValue(receipt as never);
});

describe('workflow CLI contracts with inert service boundaries', () => {
  test('manual run forwards workflow identity and a fresh ISO trigger', async () => {
    const before = Date.now();
    await expect(handlers.handleWorkflowsRun(api, { teamId: 'demo', workflowFile: 'workflow.json' })).resolves.toBe(receipt);
    expect(runner.enqueueWorkflowRun).toHaveBeenCalledOnce();
    const [passedApi, opts] = vi.mocked(runner.enqueueWorkflowRun).mock.calls[0];
    expect(passedApi).toBe(api);
    expect(opts).toEqual({ teamId: 'demo', workflowFile: 'workflow.json', trigger: { kind: 'manual', at: expect.any(String) } });
    const at = opts.trigger!.at;
    expect(new Date(at).toISOString()).toBe(at);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
  });

  test('runner once preserves run and lease options', async () => {
    const opts = { teamId: 'demo', runId: 'fixture-run', leaseSeconds: 45 };
    await expect(handlers.handleWorkflowsRunnerOnce(api, opts)).resolves.toBe(receipt);
    expect(runner.runWorkflowRunnerOnce).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test('runner tick preserves concurrency and lease options', async () => {
    const opts = { teamId: 'demo', concurrency: 2, leaseSeconds: 60 };
    await expect(handlers.handleWorkflowsRunnerTick(api, opts)).resolves.toBe(receipt);
    expect(runner.runWorkflowRunnerTick).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test('worker tick preserves worker attribution and pickup limit', async () => {
    const opts = { teamId: 'demo', agentId: 'demo-worker', workerId: 'fixture-worker', limit: 2 };
    await expect(handlers.handleWorkflowsWorkerTick(api, opts)).resolves.toBe(receipt);
    expect(runner.runWorkflowWorkerTick).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test.each([true, false])('approval forwards decision %s and optional note', async (approved) => {
    const opts = { teamId: 'demo', runId: 'fixture-run', approved, note: 'Reviewed by fixture' };
    await expect(handlers.handleWorkflowsApprove(api, opts)).resolves.toBe(receipt);
    expect(runner.approveWorkflowRun).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test('approval omits an empty note', async () => {
    await handlers.handleWorkflowsApprove(api, { teamId: 'demo', runId: 'fixture-run', approved: false, note: '' });
    expect(runner.approveWorkflowRun).toHaveBeenCalledExactlyOnceWith(api, { teamId: 'demo', runId: 'fixture-run', approved: false });
  });

  test('resume forwards the selected run', async () => {
    const opts = { teamId: 'demo', runId: 'fixture-run' };
    await expect(handlers.handleWorkflowsResume(api, opts)).resolves.toBe(receipt);
    expect(runner.resumeWorkflowRun).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test('approval polling forwards its limit', async () => {
    const opts = { teamId: 'demo', limit: 3 };
    await expect(handlers.handleWorkflowsPollApprovals(api, opts)).resolves.toBe(receipt);
    expect(runner.pollWorkflowApprovals).toHaveBeenCalledExactlyOnceWith(api, opts);
  });

  test('queue cleanup resolves the team directory but only calls the inert boundary', async () => {
    await expect(handlers.handleWorkflowsCleanupQueues(api, { teamId: 'demo' })).resolves.toBe(receipt);
    expect(cleanupQueues).toHaveBeenCalledExactlyOnceWith('/fixture/workspace-demo');
  });

  const missingCases = [
    [handlers.handleWorkflowsRun, { teamId: '', workflowFile: 'workflow.json' }, '--team-id'],
    [handlers.handleWorkflowsRun, { teamId: 'demo', workflowFile: '' }, '--workflow-file'],
    [handlers.handleWorkflowsRunnerOnce, { teamId: '' }, '--team-id'],
    [handlers.handleWorkflowsRunnerTick, { teamId: '' }, '--team-id'],
    [handlers.handleWorkflowsWorkerTick, { teamId: '', agentId: 'worker' }, '--team-id'],
    [handlers.handleWorkflowsWorkerTick, { teamId: 'demo', agentId: '' }, '--agent-id'],
    [handlers.handleWorkflowsApprove, { teamId: '', runId: 'run', approved: true }, '--team-id'],
    [handlers.handleWorkflowsApprove, { teamId: 'demo', runId: '', approved: true }, '--run-id'],
    [handlers.handleWorkflowsResume, { teamId: '', runId: 'run' }, '--team-id'],
    [handlers.handleWorkflowsResume, { teamId: 'demo', runId: '' }, '--run-id'],
    [handlers.handleWorkflowsPollApprovals, { teamId: '' }, '--team-id'],
    [handlers.handleWorkflowsCleanupQueues, { teamId: '' }, '--team-id'],
  ] as const;

  test.each(missingCases)('missing required argument is rejected before dispatch (%#)', async (handler, opts, flag) => {
    await expect(handler(api, opts as never)).rejects.toThrow(flag + ' is required');
    for (const fn of Object.values(runner)) expect(fn).not.toHaveBeenCalled();
    expect(cleanupQueues).not.toHaveBeenCalled();
  });

  test('service errors remain visible to the CLI caller', async () => {
    const error = new Error('fixture service unavailable');
    vi.mocked(runner.resumeWorkflowRun).mockRejectedValue(error);
    await expect(handlers.handleWorkflowsResume(api, { teamId: 'demo', runId: 'run' })).rejects.toBe(error);
  });
});
