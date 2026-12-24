# Distributed development-team pipeline evidence

The authoritative distributed implementation is embedded in `recipes/default/development-team.md`. Do not copy scripts or configuration from a live team to repair it. Operational policy remains disabled by default; this change does not authorize any installed team, repository, notification, merge, deployment, or closeout.

## PR and review evidence

Record exactly one `PR: https://github.com/OWNER/REPO/pull/NUMBER` field (a `- PR:` bullet is accepted). Dependency/follow-up URLs are not canonical PR evidence. Missing or ambiguous fields must be repaired rather than guessing the last URL. The observed GitHub/fixture URL must match that field.

A code/docs candidate needs a full 40-character commit in `Commit SHA(s):` or `Commit(s):`, and both latest dated PASS lines must identify only that full PR-head SHA:

```text
- 2026-12-23 21:00 UTC (test): QA: PASS <full-head-sha>
- 2026-12-23 21:01 UTC (lead): Lead Review: PASS <full-head-sha>
```

Use real UTC dates; Lead review follows QA. A later FAIL/BLOCKED, an unreviewed replacement head, or newer malformed/undated evidence cannot reuse an older PASS. Earlier unstructured notes may be superseded by new dated evidence. Lead merge also requires an explicit matching `Base branch:` and visible successful checks, and pins the inspected head using `--match-head-commit`. These checks do not authenticate ticket authors or replace independent reviewer/scope review duties.

## Revision admission and side-effect boundaries

PR sync and Lead merge capture exact ticket bytes and their canonical lane/path before validating evidence. Before deployment execution, notification transport, or merge execution, they reacquire the shared `shared-context/.ticket-board.lock` and compare the original snapshot, holding that lock until the admitted operation returns. A moved/deleted ticket or any changed byte causes a revision conflict; there is no automatic refresh of an old approval decision. Scope-parent admission also snapshots each child when reading its completion evidence and rechecks those snapshots at parent notification/Done boundaries.

The lock is **not** held across the whole read/validation pipeline: supported comments/withdrawals can commit between effects, and every later effect is fenced. A withdrawal that commits after deployment or notification has already been admitted cannot undo that effect; it blocks subsequent effects and Done. Operators must rerun with fresh evidence after resolving a conflict. Raw writers which ignore the cooperative board lock are not a supported concurrency boundary.

Done and other sync transitions call the generated helper's `transition_locked` directly under this same lock, with the original `expected_revision`. They never recursively launch the locking transition CLI. Pending-approval/staged-adapter handlers retain the same original snapshot. Merge still uses `--match-head-commit` and all existing operational, repository, human-approval, review and deployment gates. No approval is inferred from possession of the lock.

An admitted external operation holds the board lock while it runs, so board writers may wait. Approved deployment adapters and verification commands must not invoke board-mutating/locking CLIs from inside that operation. This is a cooperative local admission fence, not a distributed transaction or an exactly-once guarantee for external services.

## Configured no-PR and parent closeout

Empty admission maps remain intentional default-deny. An authorized operator must configure a per-ticket entry in `shared-context/delivery-closeout.json`; no admission is inferred from ticket prose or whether the workspace is a Git checkout.

- `operational-no-pr`: explicit authoritative workspace root, nonempty artifact SHA-256 manifest and verification argv arrays; ticket records manifest hashes and its scoped/whole policy digest. Dated QA and Lead PASS plus nonempty merge-summary/findings remain required. Artifact and snapshot paths must remain canonical inside the authorized workspace; absolute paths do not bypass human-approval matching. Guardrail artifacts still require configured human approval. Snapshot creation now also requires enabled `closeout` operational authority.
- `scope-parent`: per-ticket repository identity, ordered distinct four-digit child IDs and nonempty parent artifact manifest. The ticket declares exactly those children and records the manifest hashes. Every child must be canonical, Done, refer to the parent, have review evidence, and carry its class-specific successful completion/email record. Code/docs children additionally require the latest QA and Lead PASS to identify the same single full SHA recorded among the child’s candidate commits, with Lead after QA; the merge SHA is not substituted for the tested head. Code children can have verified, not-required, or explicitly watched deployment outcomes. Docs, operational-no-PR and nested parent children retain their own legitimate completion formats; they do not need fabricated PRs/deployments.

No live policy entries are added by this correction. Existing tickets with incomplete evidence remain blocked until independently reviewed/repaired.

## Completion receipts

Every normal merge/docs/no-PR/parent completion transport must exit successfully **and** return exactly `SENT` or `ALREADY_SENT` (surrounding whitespace is allowed). Blank output, `QUEUED`, other statuses and nonzero exits block Done; no helper invents a successful receipt. Human-action notification uses the same explicit receipt contract. Retry retains the existing event-key deduplication; a receipt does not authorize ignoring a subsequent ticket revision conflict.

## Deployment recovery

The existing automatic attempt ID remains stable. A recorded failure is matched by repository plus covered ticket/PR/merge identity, not by equality between the PR merge and the later default-branch revision deployed by the batch. Automatic adapter retries remain prohibited after failure; remediation still needs an explicit new attempt ID.

Failure notification is a separate durable obligation. An existing attempt retries only its deduplicated notification until transport reports `SENT` or `ALREADY_SENT`, then persists `notificationStatus: sent`. A failed/unconfirmed notification or configuration error cannot silently complete a watched deployment. Failures after authority admission (including adapter validation) get evidence; policy/root/authority rejection still happens before locks, evidence, or outbound effects. No fallback to the current directory is permitted for an empty working directory.

## Offline regression commands

```sh
node scripts/test-pipeline-corrections.mjs
node scripts/test-pipeline-revision-fence.mjs
node scripts/test-independent-pipeline.mjs
node scripts/test-operational-policy.mjs
```

The pipeline commands extract the distributed YAML into a temporary fixture tree and use real operational-policy admission with fixture-only paths. Adapters, GitHub and transports are mocked; the revision suite also executes real guarded transitions and tests competing board-lock writers. Python audit hooks reject actual subprocess/network execution. The independent fixture is imported unchanged from QA, including its separate transition-crash regression (B6, handled by the transition contributor). The policy command verifies default-deny and plan-only behavior before any mutation. None operates on a live team. Legacy embedded integration suites predate the operational-policy admission contract and are not a substitute for these extracted-template fixtures.
