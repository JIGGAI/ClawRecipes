# Durable ticket pickup (ticket dispatch v1)

This is an opt-in bridge into the existing workflow runner, run registry and agent
pull queues, not a second agent engine. Assignment is not activation or pickup.
The runner does not launch a session: existing supported scheduler role turns call
worker-tick and execute the returned scope in that same session. No shell/CLI
messaging fallback, notification-as-dispatch, or duplicate node worker is used.

## Activation (operator owned, after reviewed release)

1. Quiesce all existing role turns and graph workers for this team; preserve jobs,
   queues and tickets. Verify no active graph runs. Do not enable a second set of
   role jobs. Update all five existing role payloads/HEARTBEATs together to the
   claim-only contract below. Old autonomous backlog pickup must not coexist.
2. Verify installed Recipes exposes ticket-result and runner-tick's tickets receipt.
   Installing this source is not authorization to deploy, merge, email or close
   tickets. PR309 operational-policy defaults remain denied.
3. In the actual team root, create shared-context/ticket-dispatch.json explicitly:
   {"version":1,"mode":"role-pull","concurrency":2,"leaseSeconds":1800}
   Missing file preserves legacy mode. Invalid/unreadable policy is an error, never
   a legacy fallback. Ticket lease is distinct from scheduler --lease-seconds 45.
4. Through supported scheduler configuration, enable the existing/addon runner
   loop (the bundled development-team runner job is disabled by default).
   Run: openclaw recipes workflows runner-tick --team-id TEAM --concurrency 2 --lease-seconds 45
5. Resume the existing five role jobs only. Verify admission, pickup, first action,
   artifact and terminal outcome separately. A queued record is not execution.
   Live activation, role capability grants and graph/worker quiescence are not
   performed by this implementation.

## Eligibility is an explicit Lead scoping decision

An active in-progress implementation-role or testing Test/Lead ticket needs all:

    Actionability: active
    Dispatch: ready
    Dispatch Revision: prep-1
    Dispatch Scope: source-linked schema draft only; no live reads/writes; independent QA pending
    Dispatch Gate: ready
    Dispatch Dependencies: none
    Dispatch Approval: not-required

Dependencies are comma-separated exact canonical ticket numbers (e.g. 0001,0004),
each in Done; no prose interpretation or implicit dependency waiver. The Lead must
explicitly reconcile the scoped prerequisites with the parent ticket before using
none for a preparation slice. Keep parent acceptance/live safety gates intact.
Approval may be approved only with actual retained authorization; waiting/denied,
missing fields, blocked/date-gated/waiting Actionability, backlog and Done do not
admit work. The service does not authenticate an external approver from prose.
Do not use this metadata as a bypass of the operational-policy approval gates.

The immutable idempotency key is team + canonical ticket number + Dispatch Revision.
New scope, owner, QA handoff or retry needs a new Lead-approved revision. Changing
comments does not redispatch. Changed admission fields cancel an unclaimed scope;
reactivating it requires a new revision. Claimed scope remains fenced until the
holder reports terminal outcome, even if the board is reassigned meanwhile.
Global capacity counts queued, claimed and recovery-required scopes across ticks;
one outstanding scope per role. Approval waits are not admitted and consume none.

## Existing role turn contract

When policy exists, the following supersedes legacy pickup steps:

    openclaw recipes workflows worker-tick --team-id TEAM --agent-id TEAM-ROLE --limit 1 --worker-id CURRENT_SESSION_RUN_ID

Supply the current session/run identity as a cooperative attribution label. The
service checks only a nonempty caller-supplied label and a valid role queue; it does
NOT authenticate that label or prove which runtime session is executing. Operational
first-action proof still requires supported session inspection. On error stop
pickup and report an admission blocker, no legacy fallback. If no pickup is returned,
do not independently implement/review another ticket. Lead may still perform safe
board triage and gate refinement without executing unclaimed implementation work.
When pickup is returned, read the canonical ticket, recheck scope/gates, execute
only pickup.scope in this current role turn. Never spawn a duplicate worker. If a
new blocker or approval requirement is discovered, stop that scope, report blocked,
and retain all gates. Before the first substantive action, acknowledge:

    openclaw recipes workflows ticket-result --team-id TEAM --run-id RUN --claim-token TOKEN --outcome started --evidence "concrete first action"

Renew before expiry with outcome renew and progress evidence. Finish with completed,
blocked or failed and a concrete artifact/evidence path. Completed means this scoped
work finished, NOT ticket Done or acceptance, PR merge, deploy, email, or parent
closeout. Use the guarded transition path for handoff and a new revision for review.
The token is a local fencing identifier, not an external credential; keep it in the
role run, do not post it externally.

## Recovery and limits

- Run records: shared-context/workflow-runs/ticket-*/run.json; queue entries are
  ordinary workflow-queues tasks of kind ticket_pickup. Admission uses the same shared-context/.ticket-board.lock flock as transitions
  and ticket-service, held by a Python pipe-lifetime helper across the Node operation; state writes use same-directory replacement.
- Admission persisted before an enqueue crash is re-enqueued on the next tick;
  duplicate queue entries cannot acquire a second claim. Worker crash after claim
  is never assumed safe to retry. Expiry marks recovery_required and holds capacity.
- Original holder can report a terminal outcome with its token after expiry. An
  operator can do the same ONLY after supported session inspection/cancellation
  proves the old worker stopped; record evidence. Then Lead chooses a new revision.
  There is deliberately no blind automatic reclaim of executing work.
- The shared board flock is never stolen on TTL. A parent crash closes its helper
  pipe and the kernel releases the lock; the next tick safely resumes admission.
  A busy lock is an explicit retryable admission blocker. Never unlink a live lock
  file (that would create a different physical lock and break mutual exclusion).
- Do not mix graph workflows and role-pull execution in one team. Graph admission
  (including direct execution, approval/resume/poll, and internal handoff) is
  disabled under the board flock while policy exists; worker graph execution
  fails closed before queue mutation. Nested graph calls reuse their owning
  transaction, not a second flock; cross-team handoffs check the target policy
  under its own nonblocking flock. Legacy direct graph execution and worker ticks
  retain that flock through execution, serializing those operations per team; a
  concurrent board/graph mutation receives a retryable busy error. Drain historical
  graph queue entries too. Drain or move graph work before migration, never delete
  it to make admission appear ready.
- File-first workers are cooperative, not an authorization sandbox. A worker that
  ignores its claim or edits files directly can violate policy. Migration must
  update every active role payload; isolation/permissions are operator-owned.
- This change uses polling-based durable pickup, not event-triggered session wakes.
  Throughput latency is bounded by configured runner/role schedules, not instantaneous.

Malformed persisted snapshots, identity/lease mismatches, and symlink policy/lane/run storage fail closed rather than being repaired into execution authority. Only an absent policy directory entry opts out; a dangling policy symlink is invalid. Done dependencies require canonical Done lane and matching Status metadata. Expired but structurally valid leases retain terminal-only recovery.
