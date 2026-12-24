import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { resolveTeamDir } from '../workspace';
import { ticketField as field } from '../ticket-text';
import { enqueueTask, hasPendingTaskFor, type QueueTask } from './workflow-queue';
import { withWorkflowBoardTransaction } from './workflow-board-transaction';

const roles = ['lead', 'dev', 'dev-2', 'devops', 'test'];
const terminal = new Set(['completed', 'blocked', 'failed', 'cancelled']);
type DispatchStatus = 'ticket_queued' | 'ticket_claimed' | 'recovery_required' | 'completed' | 'blocked' | 'failed' | 'cancelled';
type Policy = { version: 1; mode: 'role-pull'; concurrency: number; leaseSeconds: number };
type Ticket = { file: string; number: string; lane: string; owner: string; revision: string; scope: string; dependencies: string[]; eligible: boolean; fingerprint: string };
export type TicketDispatch = {
  runId: string; teamId: string; kind: 'ticket_dispatch'; status: DispatchStatus;
  createdAt: string; updatedAt: string; ticket: Ticket; agentId: string;
  workflow: { file: string; id: string; name: string };
  trigger: { kind: string; at: string };
  claimToken?: string; workerId?: string; expiresAt?: string;
  events: Array<{ ts: string; type: string; evidence?: string }>;
};
const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const runPath = (root: string, id: string) => path.join(root, 'shared-context', 'workflow-runs', id, 'run.json');
const safeRunId = (id: string) => { if (typeof id !== 'string' || !/^ticket-[a-f0-9]{32}$/.test(id)) throw new Error('Invalid ticket dispatch run id'); return id; };

export async function ticketDispatchPolicy(root: string): Promise<Policy | null> {
  const file = path.join(root, 'shared-context', 'ticket-dispatch.json');
  // Only an absent directory entry opts out. A dangling symlink is not absence.
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Error('Invalid ticket-dispatch policy: regular file required (symlink rejected)');
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  const p: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!isRecord(p) || p.version !== 1 || p.mode !== 'role-pull' || !Number.isInteger(p.concurrency) || typeof p.concurrency !== 'number' || p.concurrency < 1 || p.concurrency > 10 || !Number.isInteger(p.leaseSeconds) || typeof p.leaseSeconds !== 'number' || p.leaseSeconds < 60 || p.leaseSeconds > 7200) throw new Error('Invalid ticket-dispatch policy; refusing legacy fallback');
  return p as Policy;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);
const timestamp = (value: unknown): value is string => matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,19) === value.slice(0,19);
const dispatchId = (teamId: string, number: string, revision: string) => 'ticket-' + digest(teamId + ':' + number + ':' + revision).slice(0,32);
type DispatchIdentity = { teamId: string; runId: string; agentId?: string };

/** Validate the whole persisted snapshot before using ANY field, including paths.
 * IDs bind the immutable admitted team/ticket/revision; current board validation is
 * separate so a withdrawn/expired worker can still acknowledge terminal failure.
 * workerId is attribution supplied by the caller, not authenticated identity.
 */
function validateDispatch(value: unknown, expected: DispatchIdentity): TicketDispatch {
  const invalid = () => { throw new Error('Malformed ticket dispatch or identity mismatch: ' + expected.runId); };
  safeRunId(expected.runId);
  if (!isRecord(value)) return invalid();
  const r = value;
  const t = r.ticket;
  if (r.kind !== 'ticket_dispatch' || r.runId !== expected.runId || r.teamId !== expected.teamId
      || !matches(r.teamId, /^[A-Za-z0-9][A-Za-z0-9_-]*$/)
      || !['ticket_queued','ticket_claimed','recovery_required',...terminal].includes(String(r.status))
      || typeof r.status !== 'string' || !timestamp(r.createdAt) || !timestamp(r.updatedAt)
      || !isRecord(t) || !matches(t.number, /^\d{4,}$/) || !matches(t.revision, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
      || !nonempty(t.scope) || !nonempty(t.owner) || !roles.includes(t.owner)
      || !['in-progress','testing'].includes(String(t.lane))
      || (t.lane === 'in-progress' && !['dev','dev-2','devops'].includes(t.owner))
      || (t.lane === 'testing' && !['lead','test'].includes(t.owner))
      || !matches(t.file, /^work\/(in-progress|testing)\/\d{4,}-[A-Za-z0-9][A-Za-z0-9._-]*\.md$/)
      || path.posix.dirname(t.file) !== 'work/' + t.lane || !path.posix.basename(t.file).startsWith(t.number + '-')
      || t.eligible !== true || !matches(t.fingerprint, /^[a-f0-9]{64}$/)
      || !Array.isArray(t.dependencies) || !t.dependencies.every(d => matches(d, /^\d+$/))
      || r.runId !== dispatchId(expected.teamId, t.number, t.revision)
      || r.agentId !== expected.teamId + '-' + t.owner || (expected.agentId !== undefined && r.agentId !== expected.agentId)
      || !isRecord(r.workflow) || r.workflow.file !== '' || r.workflow.id !== 'ticket-dispatch-v1' || r.workflow.name !== 'Ticket scope pickup'
      || !isRecord(r.trigger) || r.trigger.kind !== 'ticket' || !timestamp(r.trigger.at)
      || !Array.isArray(r.events) || !r.events.length || !r.events.every(e => isRecord(e) && timestamp(e.ts) && nonempty(e.type) && (e.evidence === undefined || nonempty(e.evidence)))) return invalid();
  const hasLease = r.claimToken !== undefined || r.workerId !== undefined || r.expiresAt !== undefined;
  const needsLease = ['ticket_claimed','recovery_required','completed','blocked','failed'].includes(r.status);
  if (hasLease || needsLease) {
    if (!matches(r.claimToken, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/) || !nonempty(r.workerId) || !timestamp(r.expiresAt)) throw new Error('Malformed ticket claim lease');
    if (r.status === 'ticket_queued' || r.status === 'cancelled') return invalid();
  }
  return r as unknown as TicketDispatch;
}

async function readDispatch(root: string, identity: DispatchIdentity): Promise<TicketDispatch> {
  const p = runPath(root, safeRunId(identity.runId));
  if (!(await fs.lstat(path.dirname(p))).isDirectory() || !(await fs.lstat(p)).isFile()) throw new Error('Dispatch run must be a regular file in a real directory; symlink rejected');
  return validateDispatch(JSON.parse(await fs.readFile(p, 'utf8')), identity);
}

async function tickets(root: string): Promise<Ticket[]> {
  const out: Ticket[] = [];
  const ids = new Set<string>();
  const done = new Set<string>();
  for (const lane of ['backlog', 'in-progress', 'testing', 'done']) {
    const dir = path.join(root, 'work', lane);
    let entries: string[];
    try {
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Ticket lane must be a directory; symlink rejected: ' + lane);
      entries = await fs.readdir(dir);
    } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    for (const filename of entries.sort()) {
      const number = filename.match(/^(\d{4,})-[A-Za-z0-9][A-Za-z0-9._-]*\.md$/)?.[1];
      if (!number) continue;
      if (ids.has(number)) throw new Error('Duplicate canonical ticket: ' + number);
      ids.add(number);
      const abs = path.join(dir, filename);
      if (!(await fs.lstat(abs)).isFile()) throw new Error('Ticket must be a regular file: ' + filename);
      const real = await fs.realpath(abs);
      if (!real.startsWith((await fs.realpath(root)) + path.sep)) throw new Error('Ticket escapes team root');
      const md = await fs.readFile(abs, 'utf8');
      const status = field(md, 'Status');
      if (lane === 'done' && status === 'done') done.add(number);
      const owner = field(md, 'Owner');
      const revision = field(md, 'Dispatch Revision');
      const scope = field(md, 'Dispatch Scope');
      const deps = field(md, 'Dispatch Dependencies');
      const dependencies = deps === 'none' ? [] : deps.split(',').map(v => v.trim());
      const approval = field(md, 'Dispatch Approval');
      const eligible = ['in-progress', 'testing'].includes(lane) && roles.includes(owner)
        && (lane !== 'in-progress' || ['dev', 'dev-2', 'devops'].includes(owner))
        && (lane !== 'testing' || ['lead', 'test'].includes(owner))
        && status === lane && field(md, 'Actionability') === 'active'
        && field(md, 'Dispatch') === 'ready' && field(md, 'Dispatch Gate') === 'ready'
        && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(revision) && scope.length > 0
        && (approval === 'not-required' || approval === 'approved')
        && deps.length > 0 && dependencies.every(d => /^\d+$/.test(d));
      const file = path.relative(root, abs);
      const fingerprint = digest(JSON.stringify({ file, owner, revision, scope, deps, approval, eligible }));
      out.push({ file, number, lane, owner, revision, scope, dependencies, eligible, fingerprint });
    }
  }
  return out.map(t => ({ ...t, eligible: t.eligible && t.dependencies.every(d => done.has(d)) }));
}

function sameAdmission(current: Ticket | undefined, admitted: Ticket): boolean {
  return !!current?.eligible && current.fingerprint === admitted.fingerprint
    && current.file === admitted.file && current.number === admitted.number && current.lane === admitted.lane
    && current.owner === admitted.owner && current.revision === admitted.revision && current.scope === admitted.scope
    && JSON.stringify(current.dependencies) === JSON.stringify(admitted.dependencies);
}

async function save(root: string, r: TicketDispatch, identity: DispatchIdentity) {
  validateDispatch(r, identity);
  const p = runPath(root, safeRunId(identity.runId));
  await fs.mkdir(path.dirname(p), { recursive: true });
  if (!(await fs.lstat(path.dirname(p))).isDirectory()) throw new Error('Run directory symlink rejected');
  try { if (!(await fs.lstat(p)).isFile()) throw new Error('Run record symlink rejected'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const temp = p + '.' + crypto.randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(r, null, 2) + '\n', { flag: 'wx' });
  await fs.rename(temp, p);
}

async function runs(root: string, teamId: string): Promise<TicketDispatch[]> {
  const dir = path.join(root, 'shared-context', 'workflow-runs');
  await fs.mkdir(dir, { recursive: true });
  const out: TicketDispatch[] = [];
  for (const id of (await fs.readdir(dir)).filter(v => v.startsWith('ticket-'))) {
    safeRunId(id);
    const r = await readDispatch(root, { teamId, runId: id });
    out.push(r);
  }
  return out;
}

/** Called under the existing runner scheduler lock. No model/session is launched here. */
export async function reconcileTicketDispatch(root: string, teamId: string) {
  const policy = await ticketDispatchPolicy(root);
  if (!policy) return { enabled: false, admitted: 0 };
  await assertDispatchStorage(root, teamId);
  const board = await tickets(root);
  const records = await runs(root, teamId);
  const now = new Date().toISOString();
  for (const r of records) {
    if (r.status === 'ticket_claimed' && Date.parse(r.expiresAt!) <= Date.now()) {
      r.status = 'recovery_required'; r.updatedAt = now;
      r.events.push({ ts: now, type: 'ticket.lease_expired' });
      await save(root, r, { teamId, runId: r.runId }); // Never redispatch an expired worker: expiry is not proof it stopped.
    }
    const current = board.find(t => t.number === r.ticket.number);
    if (r.status === 'ticket_queued' && (!sameAdmission(current, r.ticket))) {
      r.status = 'cancelled'; r.updatedAt = now;
      r.events.push({ ts: now, type: 'ticket.admission_revoked' }); await save(root, r, { teamId, runId: r.runId });
    }
  }
  const active = records.filter(r => !terminal.has(r.status));
  let admitted = 0;
  for (const ticket of board.filter(t => t.eligible).sort((a,b) => a.number.localeCompare(b.number))) {
    const runId = dispatchId(teamId, ticket.number, ticket.revision);
    if (records.some(r => r.runId === runId) || active.some(r => r.ticket.number === ticket.number || r.ticket.owner === ticket.owner) || active.length >= policy.concurrency) continue;
    const r: TicketDispatch = { runId, teamId, kind: 'ticket_dispatch', workflow: { file: '', id: 'ticket-dispatch-v1', name: 'Ticket scope pickup' }, trigger: { kind: 'ticket', at: now }, status: 'ticket_queued', createdAt: now, updatedAt: now, ticket, agentId: teamId + '-' + ticket.owner, events: [{ ts: now, type: 'ticket.admitted' }] };
    await save(root, r, { teamId, runId: r.runId }); records.push(r); active.push(r); admitted++;
  }
  // Repair persisted-before-enqueue crashes; stale duplicate queue entries cannot acquire a second claim.
  for (const r of records.filter(r => r.status === 'ticket_queued')) {
    if (!await hasPendingTaskFor(root, r.agentId, { runId: r.runId, nodeId: 'ticket-pickup' })) await enqueueTask(root, r.agentId, { teamId, runId: r.runId, nodeId: 'ticket-pickup', kind: 'ticket_pickup' });
  }
  return { enabled: true, admitted, active: active.length, recoveryRequired: records.filter(r => r.status === 'recovery_required').map(r => r.runId) };
}

export async function claimTicketDispatch(root: string, agentId: string, task: QueueTask, workerId: string) {
  return withWorkflowBoardTransaction(root, async () => {
    const policy = await ticketDispatchPolicy(root);
    if (!policy) throw new Error('Ticket dispatch is disabled');
    if (task.kind !== 'ticket_pickup' || task.nodeId !== 'ticket-pickup' || !nonempty(workerId)) throw new Error('Ticket task identity mismatch');
    const identity = { teamId: task.teamId, runId: task.runId, agentId };
    await assertDispatchStorage(root, task.teamId);
    const r = await readDispatch(root, identity);
    if (r.status !== 'ticket_queued') return null;
    const current = (await tickets(root)).find(t => t.number === r.ticket.number);
    if (!sameAdmission(current, r.ticket)) {
      r.status = 'cancelled'; r.events.push({ ts: new Date().toISOString(), type: 'ticket.admission_revoked' }); await save(root,r,identity); return null;
    }
    const all = await runs(root, task.teamId);
    if (all.some(other => other.runId !== r.runId && ['ticket_claimed','recovery_required'].includes(other.status) && other.agentId === agentId)) return null;
    const now = new Date().toISOString();
    const claimToken: string = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + policy.leaseSeconds * 1000).toISOString();
    r.status = 'ticket_claimed'; r.workerId = workerId; r.claimToken = claimToken; r.updatedAt = now;
    r.expiresAt = expiresAt;
    r.events.push({ ts: now, type: 'ticket.picked_up' }); await save(root,r,identity);
    return { runId: r.runId, ticket: r.ticket.file, scope: r.ticket.scope, revision: r.ticket.revision, claimToken, expiresAt, instruction: 'Execute only this admitted scope in this role session; do not spawn another worker or pull another ticket. Record first action and terminal outcome using ticket-result. Scope completion does not close the ticket.' };
  });
}

export async function recordTicketDispatchResult(api: OpenClawPluginApi, opts: { teamId: string; runId: string; claimToken: string; outcome: string; evidence: string }) {
  const root = resolveTeamDir(api, opts.teamId);
  return withWorkflowBoardTransaction(root, async () => {
    const policy = await ticketDispatchPolicy(root);
    if (!policy) throw new Error('Ticket dispatch disabled');
    await assertDispatchStorage(root, opts.teamId);
    if (!['started','renew','completed','blocked','failed'].includes(opts.outcome) || !nonempty(opts.evidence)) throw new Error('Valid outcome and nonempty evidence required');
    const identity = { teamId: opts.teamId, runId: opts.runId };
    const r = await readDispatch(root, identity);
    if (r.kind !== 'ticket_dispatch' || r.teamId !== opts.teamId || !r.claimToken || r.claimToken !== opts.claimToken || !['ticket_claimed','recovery_required'].includes(r.status)) throw new Error('Stale or invalid ticket claim');
    if ((r.status === 'recovery_required' || !r.expiresAt || Date.parse(r.expiresAt) <= Date.now()) && ['started','renew'].includes(opts.outcome)) throw new Error('Expired claim requires a terminal outcome, not renewal');
    if (['started','renew'].includes(opts.outcome)) {
      const current = (await tickets(root)).find(t => t.number === r.ticket.number);
      if (!sameAdmission(current, r.ticket)) throw new Error('Ticket admission revoked; stop work and record a terminal blocked outcome');
    }
    const now = new Date().toISOString();
    r.events.push({ ts: now, type: 'ticket.' + opts.outcome, evidence: opts.evidence }); r.updatedAt = now;
    if (['started','renew'].includes(opts.outcome)) r.expiresAt = new Date(Date.now() + policy.leaseSeconds * 1000).toISOString();
    else r.status = opts.outcome as 'completed' | 'blocked' | 'failed';
    await save(root,r,identity);
    return { ok: true, runId: r.runId, status: r.status, expiresAt: r.expiresAt };
  });
}

export async function assertDispatchStorage(root: string, teamId: string) {
  for (const relative of ['shared-context/ticket-dispatch.json', 'shared-context/workflow-runs', 'shared-context/workflow-queues', 'work', ...['backlog','in-progress','testing','done'].map(lane => 'work/' + lane)]) {
    try { if ((await fs.lstat(path.join(root, relative))).isSymbolicLink()) throw new Error('Dispatch symlink rejected: ' + relative); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  const dir = path.join(root, 'shared-context', 'workflow-runs');
  let entries: string[] = [];
  try { entries = await fs.readdir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  for (const id of entries) {
    const entry = path.join(dir,id);
    if ((await fs.lstat(entry)).isSymbolicLink()) throw new Error('Run directory symlink rejected');
    if (!(await fs.lstat(entry)).isDirectory()) {
      if (id.startsWith('ticket-')) throw new Error('Ticket run directory required');
      // Legacy direct execution persists flat graph run files.
      if (!id.endsWith('.json')) continue;
      const r = JSON.parse(await fs.readFile(entry, 'utf8'));
      if (!isRecord(r) || !['completed','cancelled','rejected','error'].includes(String(r.status))) throw new Error('Quiesce existing graph runs before role-pull activation');
      continue;
    }
    const p = path.join(entry, 'run.json');
    let r: unknown;
    try {
      if (!(await fs.lstat(p)).isFile()) throw new Error('Run record must be a regular file');
      r = JSON.parse(await fs.readFile(p,'utf8'));
    } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !id.startsWith('ticket-')) continue; throw e; }
    if (id.startsWith('ticket-')) validateDispatch(r, { teamId, runId: id });
    if (!id.startsWith('ticket-') && (!isRecord(r) || !['completed','cancelled','rejected','error'].includes(String(r.status)))) throw new Error('Quiesce existing graph runs before role-pull activation');
  }
  const queues = path.join(root,'shared-context','workflow-queues');
  try {
    for (const name of await fs.readdir(queues)) if ((await fs.lstat(path.join(queues,name))).isSymbolicLink()) throw new Error('Queue symlink rejected');
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
