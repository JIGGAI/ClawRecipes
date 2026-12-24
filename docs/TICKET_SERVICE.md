# Ticket mutation service v1

Tracking: vrm-development-team ticket 0026 (upstream coordination only).

Call argv (no shell interpolation):

    openclaw recipes ticket-service --team-id TEAM --contract ticket-mutation-v1 --request-json JSON

First send {"operation":"capabilities"}. Require ok=true, contract=ticket-mutation-v1,
assignmentPreservesLane=true, optimisticRevision=true and guardedDone=true. An older
plugin/helper, unavailable Python/runtime, malformed receipt or any nonzero exit is
an integration blocker, never permission for a client-side filesystem write.
The installed team needs this release's scripts/ticket-transition.py (internal
contract ticket-transition-v1, transition_locked and reconcile_locked hooks;
recovery receipt ticket-transition-recovery-v1). The service deliberately
does NOT copy or install it. main resolves the configured personal workspace, not
workspace-main; without a compatible helper it fails closed there too.

Operations:
- read: path → content/revision (SHA-256 of exact UTF-8 bytes, including CRLF).
- create: path, content, expectedRevision:null; unique new backlog only.
- assign: path, owner, expectedRevision; lane unchanged (including testing/lead).
- move: path, to, optional owner/actionability, expectedRevision; explicit activation.
  Owner/lane must be valid; moving to testing does not silently choose Test.
- comment: path, comment, expectedRevision; additive dated text, multiline content
  quoted to prevent frontmatter injection.
- replace: path, content, expectedRevision; optimistic requirements/body edit only.
  Lifecycle, actual Delivery Class/Delivery Classification, repository/parent/child
  identity, canonical PR/full commit/base fields, approval/review evidence and the
  entire Comments history are immutable here. New reviewer notes use additive
  comment; trusted Lead/reviewer tooling owns explicit identity registration.
  Create cannot supply these closeout/admission claims. Missing Owner is normalized
  to an empty queued owner; blank-owner assignment is supported. Protected lines
  are byte-exact, including casing, indentation, bullets, spacing and LF/CRLF;
  normalized key/value equality is not sufficient because downstream parsers
  differ. Generic replace cannot repair ambiguous legacy metadata into active
  syntax or normalize its newlines. Create rejects ambiguous Owner/Status variants.

Ticket text accepts only LF and CRLF line boundaries (mixed LF/CRLF is preserved).
Service inputs and existing ticket content, runner field parsing, transition
metadata and pipeline evidence reads reject other line separators and lone CR.
Validation never converts them into accepted boundaries. Protected-line comparison
retains exact original bytes after validation; it does not normalize syntax.
Legacy text with unsupported separators requires explicit, separately reviewed
repair, not automatic cleanup by a generic edit. The service and generated Python
helpers share one tested grammar with the TypeScript field parser.

Parser-only verification: `vitest run tests/ticket-text-boundaries.test.ts`.

Every non-capabilities success returns {ok,contract,operation,teamId,path,revision,content}.
Capabilities returns operations [read,assign,move,comment,replace,create] instead of
path/content/revision. Maximum JSON argv input is 64 KiB. A stale revision rejects
with CONFLICT before mutation; re-read and merge, never silently retry stale content.
Unsupported delete and move-to-goals must be retired/fail closed in clients.

Only canonical work/{backlog,in-progress,testing,done}/NNNN-slug.md paths are accepted;
symlinks, traversal and duplicate ticket numbers reject. New backlog content cannot
claim dispatch/completion state. Generic Done is prohibited; only the separately
authorized synchronizer may close tickets. Assignment never means pickup.

Legacy guarded dispatch delegates its allocation + ticket/inbox creation to an
internal intake operation of this same service; it does not directly allocate or
write canonical tickets. Intake quotes request text so it cannot become metadata.

Service owns TEAM/shared-context/.ticket-board.lock using Python fcntl. Clients
must not acquire it around the subprocess. assign/move call the SAME generated
transition_locked function while holding that lock; comments/body changes/creation
share it. Runner admission/claims/results hold that identical physical flock via a
short-lived Python pipe helper. They reconcile pending undo journals BEFORE
allocation, reads or revision checks; corrupt journals and missing recovery
capabilities fail closed. Guarded board listing is also fenced. Do not
unlink/recreate a live lock file. See TICKET_TRANSITION_RECOVERY.md.

This is a cooperative file-first consistency boundary, not caller authentication
or an authorization sandbox. Restrict raw ticket edits and trust the installed
helper as executable team tooling. It does not authenticate approvals from prose,
validate every workflow acceptance criterion, deploy, send email, or launch agents.

Offline verification: npm test -- --run tests/ticket-service.test.ts
