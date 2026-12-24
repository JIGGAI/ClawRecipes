# Ticket transition recovery (B6/B7)

The generated `scripts/ticket-transition.py` is a cooperative, journaled board transaction, not a multi-file atomic rename. All supported readers and writers must acquire the same exclusive `shared-context/.ticket-board.lock`, then call `reconcile_locked(root)` **before** resolving paths, checking revisions, reading ticket content, allocating ticket numbers, or evaluating WIP/dependencies. Hold the lock through the operation and receipt. Reconciliation never recursively acquires it. A missing reconciliation capability on a guarded board must fail closed.

## Integration

- Python service: load both `transition_locked` and `reconcile_locked` from the installed helper. After taking the board lock, call `reconcile_locked(root)` before any board read. Transition calls also reconcile internally.
- Node lock owner: while holding that same lock, run `python3 scripts/ticket-transition.py --root TEAM --reconcile-locked --json` and require exit 0 plus `{ "contract": "ticket-transition-recovery-v1", "recovered": boolean }` before continuing. This flag trusts that the caller already owns the physical lock; it is not a standalone recovery command.
- Standalone recovery: `python3 scripts/ticket-transition.py --root TEAM --reconcile --json` takes the shared lock itself. Never invoke this locking form from a lock owner.
- Pipeline discovery: sync canonical-testing scans, Lead ID/direct-path selection, and parent child selection take the exact board lock and reconcile BEFORE glob/existence/path resolution. Discovery releases its lock before evidence snapshot/capture to avoid recursive flock; later snapshots/effect boundaries still reconcile and revalidate exact bytes. Even an empty testing lane must recover the last interrupted rename. Sync/Lead entrypoints deny absent authority and plan-only requests before recovery effects, then recheck authority on the recovered board before processing.
- The normal transition receipt remains `ticket-transition-v1`. No generic Done authority is added; PR309 operational-policy and synchronizer-owned gates remain unchanged.

## Persistence protocol

1. Validate the complete original ticket (including unique metadata, lane/Status agreement, expected revision, owner and WIP) while holding the lock.
2. Persist an undo record in `shared-context/.ticket-transition-journal.json` by same-directory temporary write, file fsync, rename, and directory fsync. The record contains the exact original/proposed UTF-8 content, original mode, and canonical source/target paths.
3. Replace source content using a flushed/fsynced temporary file and sync its directory. Rename between lanes when needed, then sync both lane directories.
4. Remove the journal and sync shared-context. Journal removal is the logical commit point. If a failure occurs after commit but before the caller receives success, the outcome can already be committed; re-read the canonical board rather than blindly repeating a transition/comment.

On an ordinary pre-commit exception, the helper immediately attempts rollback. After process death, the next supported lock owner reconciles first: validate the journal and exact current bytes, restore the original path/content/mode, sync both directories, then remove/sync the journal. Recovery itself is restartable. Unexpected content, duplicate identities, malformed journals, or symlinked storage block recovery without discarding the journal or overwriting external edits. Persistent storage failure likewise blocks access until recovery can succeed; it does not permit a read of intermediate state.

Only whole old/new ticket states become visible to cooperating readers. Unlocked raw filesystem readers can see intermediate bytes, and raw filesystem writers are outside this cooperative transaction contract. A crashed temporary write may leave a hidden noncanonical temp file; it is ignored, never treated as a ticket or authoritative journal. Do not delete the authoritative journal to unblock a board.

File/directory fsync ordering targets ordinary local POSIX filesystems. Tests demonstrate process interruption and injected I/O exceptions, not physical power-loss guarantees across arbitrary network filesystems, hardware caches, or filesystems that do not honor fsync.

## Unassigned intake

Backlog tickets may have missing, empty, or horizontal-whitespace-only `Owner:`. Explicit assignment sets exactly one Owner without changing lane or consuming the following Status line. Missing/empty Owner outside backlog is rejected. Parsing is line-bounded, preserves CRLF ticket bytes where untouched, and rejects duplicate metadata fields before mutation.

## Verification

`./node_modules/.bin/vitest run tests/ticket-transition-guarded.test.ts tests/ticket-transition-recovery.test.ts tests/ticket-service.test.ts`

The extracted-Python fixture tests subprocess termination and ordinary exceptions after every forward persistence boundary (18 moving / 15 same-lane), and after every rollback boundary (9 before / 10 after lane rename): 104 fault/crash cases, plus 16 failures injected before actual persistence syscalls (120 total). Ordinary exceptions are also checked for immediate consistency before any subsequent recovery call. It additionally checks repeated recovery, exact CRLF/mode rollback, persistent failure, corrupted/conflicting journals, symlink/traversal/duplicate refusal, revision checks after recovery, and both CLI lock modes. The independent QA B6 fault injection runs unchanged against this extracted implementation. B7 tests exercise actual service create→assign→activate for blank/missing owners and reject duplicate fields.

Service/runner integration of this seam is required separately before claiming end-to-end crash-safe reads. This document does not authorize live script replacement, policy changes, PR merge, deployment, or publication.
