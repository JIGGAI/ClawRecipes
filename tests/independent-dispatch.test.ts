import { beforeEach, afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { runWorkflowRunnerTick } from '../src/lib/workflows/workflow-tick';
import { runWorkflowWorkerTick } from '../src/lib/workflows/workflow-worker';
import { recordTicketDispatchResult } from '../src/lib/workflows/ticket-dispatch';
import { enqueueTask } from '../src/lib/workflows/workflow-queue';
import { withWorkflowSchedulerLock } from '../src/lib/workflows/workflow-scheduler-lock';

const api = { config: {} } as OpenClawPluginApi;
let base: string, root: string, previous: string | undefined;
const teamId = 'test-team';
async function ticket(id = '0001', owner = 'dev', overrides: Record<string,string> = {}) {
  const values = { Owner: owner, Status: 'in-progress', Actionability: 'active', Dispatch: 'ready', 'Dispatch Revision': 'v1', 'Dispatch Scope': 'Source-only schema preparation; no live writes', 'Dispatch Gate': 'ready', 'Dispatch Dependencies': 'none', 'Dispatch Approval': 'not-required', ...overrides };
  const file = path.join(root, 'work', values.Status, id + '-task.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '# Task\n' + Object.entries(values).map(([k,v]) => k + ': ' + v).join('\n') + '\n');
  return file;
}
const tick = () => runWorkflowRunnerTick(api, { teamId, concurrency: 2, leaseSeconds: 45 });
const worker = (role = 'dev', workerId = 'session:one') => runWorkflowWorkerTick(api, { teamId, agentId: teamId + '-' + role, workerId });
async function records() {
  const dir = path.join(root,'shared-context','workflow-runs');
  return Promise.all((await fs.readdir(dir)).filter(s => s.startsWith('ticket-')).map(async id => JSON.parse(await fs.readFile(path.join(dir,id,'run.json'),'utf8'))));
}
beforeEach(async () => {
  previous = process.env.OPENCLAW_WORKSPACE;
  base = await fs.mkdtemp(path.join(os.tmpdir(),'ticket-dispatch-'));
  process.env.OPENCLAW_WORKSPACE = path.join(base,'workspace');
  root = path.join(base,'workspace-' + teamId);
  await fs.mkdir(path.join(root,'shared-context'), { recursive: true });
  await fs.writeFile(path.join(root,'shared-context','ticket-dispatch.json'), JSON.stringify({ version:1, mode:'role-pull', concurrency:2, leaseSeconds:1800 }));
});
afterEach(async () => {
  if (previous === undefined) delete process.env.OPENCLAW_WORKSPACE; else process.env.OPENCLAW_WORKSPACE = previous;
  await fs.rm(base, { recursive:true, force:true });
});

describe('durable eligible ticket bridge', () => {
  test('tick dispatches once, role picks up once and records first action/outcome without closing ticket', async () => {
    const file = await ticket();
    expect((await tick()).tickets.admitted).toBe(1);
    expect((await tick()).tickets.admitted).toBe(0);
    const first = await worker();
    expect(first).toHaveProperty('pickup');
    if (!('pickup' in first) || !first.pickup) throw new Error('No pickup');
    const { runId, claimToken } = first.pickup;
    expect((await worker('dev','session:two'))).not.toHaveProperty('pickup');
    await recordTicketDispatchResult(api, { teamId, runId, claimToken, outcome:'started', evidence:'Read source register; schema draft begun' });
    await recordTicketDispatchResult(api, { teamId, runId, claimToken, outcome:'completed', evidence:'outbox/schema.md independent QA pending' });
    expect((await records())[0].events.map(e => e.type)).toEqual(['ticket.admitted','ticket.picked_up','ticket.started','ticket.completed']);
    expect(await fs.readFile(file,'utf8')).toContain('Status: in-progress');
    expect((await tick()).tickets.admitted).toBe(0);
  });
  test('approval waits, explicit blocked/date gates, queued assignment and unmet dependencies never dispatch', async () => {
    await ticket('0001','dev',{'Dispatch Approval':'waiting'});
    await ticket('0002','dev-2',{Actionability:'blocked'});
    await ticket('0003','devops',{'Dispatch Dependencies':'0009'});
    await ticket('0004','dev',{Status:'backlog'});
    await ticket('0005','test',{Status:'testing','Dispatch Gate':'waiting'});
    expect((await tick()).tickets.admitted).toBe(0);
  });
  test('global bound persists across ticks; per-role bound permits independent roles', async () => {
    await ticket('0001','dev'); await ticket('0002','dev'); await ticket('0003','dev-2'); await ticket('0004','devops');
    expect((await tick()).tickets.admitted).toBe(2);
    expect((await tick()).tickets.admitted).toBe(0);
    expect((await records()).map(r => r.ticket.owner).sort()).toEqual(['dev','dev-2']);
  });
  test('revalidates admission before pickup and requires new revision after cancellation', async () => {
    await ticket(); await tick(); await ticket('0001','dev',{Actionability:'blocked'});
    expect(await worker()).not.toHaveProperty('pickup');
    expect((await records())[0].status).toBe('cancelled');
    await ticket(); expect((await tick()).tickets.admitted).toBe(0);
    await ticket('0001','dev',{'Dispatch Revision':'v2'}); expect((await tick()).tickets.admitted).toBe(1);
  });
  test('expired execution is fenced rather than duplicated; terminal acknowledgment permits explicit next revision', async () => {
    await ticket(); await tick(); const first = await worker();
    if (!('pickup' in first) || !first.pickup) throw new Error('No pickup');
    const {runId,claimToken} = first.pickup;
    const p = path.join(root,'shared-context','workflow-runs',runId,'run.json');
    const r = JSON.parse(await fs.readFile(p,'utf8')); r.expiresAt = '2020-01-01T00:00:00Z'; await fs.writeFile(p,JSON.stringify(r));
    await tick(); expect((await records())[0].status).toBe('recovery_required');
    await ticket('0001','dev',{'Dispatch Revision':'v2'}); expect((await tick()).tickets.admitted).toBe(0);
    await expect(recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'renew',evidence:'alive'})).rejects.toThrow('Expired');
    await recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'failed',evidence:'Original worker stopped; partial artifact retained'});
    expect((await tick()).tickets.admitted).toBe(1);
  });
  test('duplicate queue entries and overlapping ticks never create two pickups', async () => {
    await ticket();
    const results = await Promise.allSettled([tick(), tick()]);
    expect(results.some(r => r.status === 'fulfilled')).toBe(true);
    expect((await records()).length).toBe(1);
    const r = (await records())[0];
    await enqueueTask(root,teamId+'-dev',{teamId,runId:r.runId,nodeId:'ticket-pickup',kind:'ticket_pickup'});
    const a = await worker(); const b = await worker('dev','other-session');
    expect(a).toHaveProperty('pickup'); expect(b).not.toHaveProperty('pickup');
  });
  test('persisted admitted task is repaired after queue loss before pickup', async () => {
    await ticket(); await tick();
    await fs.writeFile(path.join(root,'shared-context','workflow-queues',teamId+'-dev.jsonl'),'');
    await tick(); expect(await worker()).toHaveProperty('pickup');
  });
  test('malformed policy and symlink locks fail closed; missing policy is opt-out', async () => {
    await fs.writeFile(path.join(root,'shared-context','ticket-dispatch.json'),'{}');
    await expect(tick()).rejects.toThrow('Invalid');
    await fs.unlink(path.join(root,'shared-context','ticket-dispatch.json'));
    expect((await tick()).tickets.enabled).toBe(false);
    await fs.unlink(path.join(root,'shared-context','.ticket-board.lock'));
    await fs.symlink(path.join(root,'foreign-lock'), path.join(root,'shared-context','.ticket-board.lock'));
    await expect(tick()).rejects.toThrow('lock failed');
  });
  test('lock releases on exceptions and rejects overlapping owner', async () => {
    await expect(withWorkflowSchedulerLock(root, async () => { throw new Error('fixture'); })).rejects.toThrow('fixture');
    await withWorkflowSchedulerLock(root, async () => {
      await expect(withWorkflowSchedulerLock(root, async () => true)).rejects.toThrow('busy');
    });
  });
  test('revoked approval prevents started/renew while terminal blocked remains recordable', async () => {
    await ticket(); await tick(); const first = await worker();
    if (!('pickup' in first) || !first.pickup) throw new Error('No pickup');
    const {runId,claimToken}=first.pickup;
    await ticket('0001','dev',{'Dispatch Approval':'waiting'});
    await expect(recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'started',evidence:'read source'})).rejects.toThrow('revoked');
    await recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'blocked',evidence:'Approval withdrawn; stopped before changes'});
    expect((await records())[0].status).toBe('blocked');
  });
  test('requires exact role/session identity and rejects active graph mixing', async () => {
    await expect(runWorkflowWorkerTick(api,{teamId,agentId:teamId+'-dev'})).rejects.toThrow('worker-id');
    await expect(worker('../../outside')).rejects.toThrow('role queue');
    const dir=path.join(root,'shared-context','workflow-runs','graph-active');
    await fs.mkdir(dir,{recursive:true}); await fs.writeFile(path.join(dir,'run.json'),JSON.stringify({status:'awaiting_approval'}));
    await ticket(); await expect(tick()).rejects.toThrow('Quiesce existing graph');
  });
  test('validates canonical dependencies and malformed duplicate ticket metadata', async () => {
    await ticket('0001','lead',{Status:'done'});
    await ticket('0002','dev',{'Dispatch Dependencies':'0001'});
    expect((await tick()).tickets.admitted).toBe(1);
    const file=await ticket('0003','dev-2'); await fs.appendFile(file,'Owner: devops\n');
    await expect(tick()).rejects.toThrow('Duplicate ticket field');
  });

});

describe('independent runner boundary regressions',()=>{
  test('rejects symlink lane even when target stays inside team',async()=>{
    await ticket();
    await fs.rename(path.join(root,'work','in-progress'),path.join(root,'work','aliased'));
    await fs.symlink(path.join(root,'work','aliased'),path.join(root,'work','in-progress'));
    await expect(tick()).rejects.toThrow('symlink');
  });
  test('malformed lease cannot be renewed into valid lease',async()=>{
    await ticket(); await tick(); const first = await worker();
    if (!('pickup' in first) || !first.pickup) throw new Error('No pickup');
    const {runId,claimToken}=first.pickup;
    const p=path.join(root,'shared-context','workflow-runs',runId,'run.json');
    const r=JSON.parse(await fs.readFile(p,'utf8')); r.expiresAt='garbage'; await fs.writeFile(p,JSON.stringify(r));
    await expect(recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'renew',evidence:'resume'})).rejects.toThrow();
  });
  test('result rejects mismatched persisted run identity before writing elsewhere',async()=>{
    await ticket(); await tick(); const first=await worker();
    if (!('pickup' in first) || !first.pickup) throw new Error('No pickup');
    const {runId,claimToken}=first.pickup;
    const p=path.join(root,'shared-context','workflow-runs',runId,'run.json');
    const r=JSON.parse(await fs.readFile(p,'utf8')); r.runId='../qa-unexpected'; await fs.writeFile(p,JSON.stringify(r));
    await expect(recordTicketDispatchResult(api,{teamId,runId,claimToken,outcome:'completed',evidence:'fixture'})).rejects.toThrow();
  });
});


describe('independent mode isolation regressions',()=>{
  test('dangling policy symlink fails closed instead of selecting legacy mode',async()=>{
    await fs.unlink(path.join(root,'shared-context','ticket-dispatch.json'));
    await fs.symlink(path.join(root,'missing-policy'),path.join(root,'shared-context','ticket-dispatch.json'));
    await expect(tick()).rejects.toThrow();
  });
  test('public graph admission rejects role-pull before creating graph state',async()=>{
    const {enqueueWorkflowRun}=await import('../src/lib/workflows/workflow-runner');
    const dir=path.join(root,'shared-context','workflows'); await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'qa.json'),JSON.stringify({id:'qa',nodes:[{id:'start',kind:'start'},{id:'end',kind:'end'}]}));
    await expect(enqueueWorkflowRun(api,{teamId,workflowFile:'qa.json'})).rejects.toThrow('Role-pull');
  });
});


describe('independent dependency and concurrency verification',()=>{
  test('dependency in Done with contradictory Status cannot admit dependent work',async()=>{
    const done=await ticket('0001','lead',{Status:'done'});
    await fs.writeFile(done,(await fs.readFile(done,'utf8')).replace('Status: done','Status: testing'));
    await ticket('0002','dev',{'Dispatch Dependencies':'0001'});
    const result=await tick();
    expect(result.tickets.admitted).toBe(0);
  });
  test('overlapping role worker calls return at most one pickup',async()=>{
    await ticket(); await tick();
    const result=await Promise.allSettled([worker('dev','session:a'),worker('dev','session:b')]);
    expect(result.filter(r=>r.status==='fulfilled' && 'pickup' in r.value && r.value.pickup)).toHaveLength(1);
    expect((await records()).filter(r=>r.status==='ticket_claimed')).toHaveLength(1);
  });
});
