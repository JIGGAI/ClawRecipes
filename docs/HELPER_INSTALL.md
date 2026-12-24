# Managed ticket helper generations (review candidate)

Supported command: `openclaw recipes helper-install --team-id TEAM --request-json JSON`.
Uses an existing **resolved workspace** and the installed plugin's bundled
development-team recipe only; it does not fetch code, accept caller-provided code, install a plugin,
edit role instructions, enable a runner, or mutate tickets. Python 3.10+ and local
POSIX flock/rename/fsync semantics are required. This is cooperative consistency,
not protection from a privileged local filesystem writer. The standard resolver
includes deployment environment overrides and conventional workspace fallback;
this command does not prove authoritative configured-team membership. Receipts
include the absolute unlinked resolved `root`, checked by the handler. The `teamId`
label is not a maintenance identity or authorization proof.

## Operations and receipts

- `{"operation":"inspect"}`: read-only installed pointer revision, launcher digest,
  managed flag and generation. No import, lock creation or board recovery.
  `ok:true` means observation completed, **not** that installation is healthy.
  `state` distinguishes `unprovisioned`, `unmanaged`, `recovery-required`,
  `incomplete-publication`, and `managed`; `healthy` is scoped to manifest/launcher
  consistency, not lock availability, running service health or rollout readiness.
  Missing and empty pointers differ: absence has null revision; every existing
  byte sequence, even empty/malformed, has its exact SHA256. An established launcher
  without a valid manifest is unhealthy. `rollbackTarget.available` separately
  verifies the retained closure; availability does not waive use/journal gates.
- `{"operation":"install","expectedRevision":null,"expectedLauncherSha256":null}`:
  initialize a previously unprovisioned helper path. For managed updates supply
  both exact values from inspect; missing/stale values fail before publication.
- `{"operation":"rollback","expectedRevision":"…","expectedLauncherSha256":"…"}`:
  restore the prior generation only if the current activation has never been
  imported. Any use, even capabilities or a failed import, prohibits rollback.

Successful mutations return contract=helper-generation-v1, exact pointer revision,
previousRevision, generation, per-file SHA256 and launcher SHA256. Same-generation
installation after CAS/current validation and both locks is `unchanged:true`: it
preserves revision, activation/use history and previous target. Repeating that
no-op request is safe; stale requests for a real upgrade still conflict. An
incomplete first publication must finish its launcher rather than return a no-op. Hashes establish
byte identity, not publisher authentication. Release provenance and approval remain
operator/reviewer gates. Failures never authorize direct file edits or blind retries.

## Publication and reader lifetime

The fixed scripts/ticket-transition.py launcher takes a shared admission flock
**before** reading current.json or importing either helper. It keeps that descriptor
for its process lifetime. Both transition and operational_policy bytes are loaded
from one verified, immutable generation. Compilation uses the historical logical
filename, preserving the release policy's existing __file__ team-root validation;
no policy assertion is removed. The mutable Python import path is not used for
this companion. CLI, ticket-service runpy and graph recovery runpy use the same
launcher. Generic text readers see an unchanged launcher and immutable generations;
old generation directories are retained, never garbage-collected here.

The installer requires an exclusive **nonblocking** admission flock, then the
existing physical shared-context/.ticket-board.lock. If either is busy it refuses
without publishing; it never steals, replaces, or TTL-reclaims a lock. Nonblocking
acquisition avoids inverse lock-order deadlock with graph consumers that already
hold the board lock. Exclusivity is the drain proof for **managed consumers**, not
an inference from a process list. New managed readers fail BUSY before import
while publication holds the lease. Busy callers must surface the blocker, not
fall back to legacy discovery.

New scripts/store/generations/shared-context directories are fsynced along with
their parents in dependency order; permanent lock files and their containing
directories are fsynced before pointer/launcher publication. Retried initialization
resyncs existing entries, without replacing lock identities.

A complete two-module dependency closure is syntax checked without import and
staged durably before one atomic current.json replacement publishes it. Undeclared
non-stdlib imports and dynamic import entrypoints are refused. The initial stable
launcher is published last, and is never overwritten during managed upgrades;
its existing permissions are preserved. Backend source is read-only (0444).
Kitchen unconditionally reserves helper writes, including before initialization.
Recipes scaffolding uses the same permanent admission lock, held from observation
through durable helper write. If scaffold wins first, its legacy bytes remain and
managed initialization refuses adoption; if installer wins, scaffold refuses while
busy, then skips managed artifacts in create-only mode or rejects overwrite. A
malformed/incomplete pointer also reserves the paths. Generic `.ticket-helper`
writes are always refused. This requires all supported writers to run the paired
reviewed implementations; already-running old scaffold code does not acquire this
lease retroactively. No old/in-flight provisioner drain is inferred from deployment.
Ordinary legacy scaffolding remains legacy; it is not automatic managed adoption.

## Interruption and rollback

A crash before the pointer replacement leaves the prior generation authoritative.
After replacement, inspect identifies the committed generation even if the receipt
was lost. Stale expected revisions refuse a blind retry. If first initialization
commits a pointer but not its launcher, inspect reports `incomplete-publication`,
`managed:false`, `healthy:false` with a revision;
retry only with freshly reviewed revision and absent-launcher expectation. Staged
unreferenced directories are inert and retained on interruption; no broad cleanup.
Any pending board recovery journal refuses installation; the installer never
reconciles it. Rollback is allowed only to a complete retained prior generation,
under both locks, and before the persisted first-use marker. No automatic rollback
across helper use, board effects or unknown state.

## Critical legacy boundary — existing unmanaged helpers remain unsupported

An existing non-managed launcher or standalone operational_policy.py returns
LEGACY_READERS_UNFENCED **before any directory or lock creation**. There is no
force/assume-quiesced flag. Already-loaded legacy helpers have no admission lease;
an atomic rename cannot make them participate retroactively. Pausing cron is not
a migration proof, and this code deliberately does not treat it as one.

This candidate supplies safe first provisioning and subsequent managed generation
updates. It does **not** claim a safe hot adoption of an existing unmanaged legacy helper.
That one-time adoption still requires a separately reviewed supported host/team
maintenance mechanism covering legacy process admission and all actual writers,
or an independently proven compatible legacy bootstrap. No deletion of the old
helper to trick the initializer is permitted. No new maintenance authority is
silently assumed. Role claim migration, hygiene semantics, operational pipeline
migration and runner activation remain separate work.

## Review and tests

Run tests/helper-generation.test.ts in disposable HOME/state/config. Fixtures are
fresh synthetic directories, mock versioned consumers and benign I/O fault injection;
no production team data, exploitation or live control-plane mutation. Tests cover
CAS, closure, old consumer drain, new admission refusal, board lock identity,
pre/post-publication failure, conservative rollback, existing holds, and the real
bundled release through CLI/service/graph readers. Review the Python strings as
executable source as well as the TypeScript handler and CLI registration.

Cross-repository companion: Kitchen workspace-file-safety generic writer rejection
for scripts/ticket-transition.py, scripts/operational_policy.py and scripts/.ticket-helper.
Both candidates require independent exact-head review, ordinary PR/CI and a release
before any local rollout. No version bump/publication/install is part of this change.

## Required authority for any later legacy adoption (not implemented)

For an existing workspace with unmanaged helpers, a maintenance owner must be
authorized to close new admission, disable automatic restart, and drain
processes/descendants in **every** actual execution domain:

- Gateway agent/manual/subagent/tool and CLI/service/graph execution admission,
  with the operator's scoped schedule coordination as only one part of that boundary.
- Kitchen HTTP helper/file-editor routes and its owned workers, controlled by the
  Kitchen service supervisor; stopping its own children alone does not cover others.
- The host supervisor/user process domains admitting independent CLI, Python,
  scaffold/update, operational-policy imports and manual writers, plus any remote
  writer/other host with access to this exact root. If such callers are not confined
  to controllable scopes, no complete supported boundary has been established.

Required authority is scoped stop/drain/restart control of those enumerated domains
and their restart/admission sources, not permission for a broad host shutdown or
permission to assert quiescence. No specific systemd unit/cgroup or controlling API
has been established by this change; identifying and proving those bindings remains
a prerequisite. Gateway suspension, cron pauses and process snapshots do not suffice.
A maintenance-owner receipt must be actively verifiable and bound to canonical
configured root, scope and closed-admission epoch, remaining effective across
adopter crash/restart. Caller-supplied booleans are not receipts.

Only within that proven boundary could a separately reviewed journaled offline
adopter verify legacy digests, reject pending journals, preserve immutable backups,
handle every standalone policy consumer, stage pointer/launcher with durable
ordering, and verify capabilities before reopening compatible admission. Ambiguous
states remain closed. Pre-use rollback requires the same owner exclusion and exact
legacy set; after use requires separate recovery review. No delete-to-initialize.

Safe work without live supervisor authority: the managed fixes and synthetic
regression contracts in this candidate, documentation of the owner/adopter protocol,
and (with separate design approval) pure transaction-state/journal schemas, fake-owner
lease contracts and synthetic interruption tests. None proves real scope coverage or
grants permission to implement/control live maintenance. The deployment owner coordinates
and authorizes later maintenance. Existing operational holds and runner activation
remain separate; this candidate does not unblock existing legacy installations.
