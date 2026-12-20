# Development-team operational safety

New scaffolds have operations disabled. Independent board triage, QA and non-Done
handoffs continue. Scheduled workers must not enable policy themselves.

An operator must configure the create-only shared-context/operational-policy.json
before PR synchronization, deployment, merge, notification, Done closeout or retention.
Schema version 1 requires every emitted field. Unknown/obsolete schemas, missing
fields, false enabled, mismatched team/root/repository/environment, noncanonical paths
and symlinks fail closed before operational effects. Authority records the operator's
approval reference; it is not authentication against someone who can edit team files.
Protect the workspace and policy with the same filesystem controls as scripts.

Use absolute canonical paths; usernames and installations are never inferred.
Repositories map exact GitHub owner/name to primary checkouts with matching origin.
The successRoot must be the team's shared-context/deployments/success directory.
allowedWorktreeRoots authorizes descendants only, never the directory itself or /.
releaseRoot is explicit. Retention never accepts process-check, live/rollback or grace
period overrides; existing dirty/process/live/rollback/merge checks remain in force.

adapterPaths requires cloudRepository, runtimeRepository, runtimeEnv, backupRoot,
planRoot, registryConfig and runtimeState for adapter/deploy/sync. Supply existing
operator-managed dependencies, not credentials in the policy. Adapter configuration
must match the approved repository checkout and environment. Bundled adapters are
staged disabled and must be independently configured/reviewed before activation.

Run the operational helper with --plan (normal required identifying arguments still
apply). Retention's default without --apply is a policy-only plan. These plans validate
configuration and print a summary without locks, Git subprocesses, index refresh,
network, notifications or writes. They deliberately do not compute deployment state
or deletion eligibility. Albert's positional plan command is a separate mutating
maintenance-plan producer; it remains gated. --dry-run on sync/merge is policy-only.

The gate supplements—not replaces—existing exact-head, QA, merge, deployment,
closeout and retention checks. Board-wide sync rejects unauthorized repositories
before processing any ticket. A policy cannot authorize an otherwise forbidden merge.
Existing installations are not modified by this repository change. Migration and
activation require a separate operator review; do not run Lead to test this patch.
The live-workspace recipe importer is disabled because importing operational state
can overwrite reviewed safe defaults. Edit bundled templates under review instead.

Regression: node scripts/test-operational-policy.mjs. Fixtures use filesystem
snapshots plus Python audit-hook subprocess/network sentinels; no live deployment,
notification, merge, retention or scheduler is exercised.
