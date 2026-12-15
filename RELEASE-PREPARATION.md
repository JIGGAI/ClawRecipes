# Reviewed npm release: 0.5.6

## Scope
Prepared only: no publish, tag, merge, dispatch, gateway restart or live config
changes. All changes require a reviewed PR. Registry checked 2026-12-15: latest
0.5.5; 0.5.6 absent (404). Recheck before release; this reserves nothing.

## Artifact gate
Use Node 24 and npm >=11.5.1. Run npm ci --include=dev, then
node scripts/release-check.mjs. This runs version checks, lint, tests,
bundled team-recipe checks, and real npm pack verification.
Prepack builds the plugin and syncs/checks the manifest.
Recipes prepack bundles index.ts into dist/index.js.
The verifier extracts the actual tgz, checks versions, entrypoints and assets,
and imports packed JS with temporary HOME/state/config paths. It prints SHA-256.
It reuses checkout dependencies: this is NOT a clean consumer install, gateway
registration, lifecycle integration or proof of OIDC authorization. The existing
live scaffold-smoke scripts are deliberately not run.

Release artifact workflow is review-only: no version bumps, tags, git writes,
GitHub releases or announcements. Publish is manual-only on main with an explicit
version confirmation; it builds, verifies, uploads and publishes the SAME archive
with scripts disabled. Canary publication is explicitly paused.

## External settings required (not changed here)
On npmjs.com, @jiggai/recipes → Settings → Trusted publishing:
- Provider: GitHub Actions
- Organization/user: **JIGGAI**
- Repository: **ClawRecipes** (exact spelling)
- Workflow filename: **publish.yml** (not a path or release.yml)
- Environment name: **npm** (matches the job)
- Allowed actions: enable **npm publish**. Stage-only does not authorize this
  workflow. Dist-tag management permission is not required.

In GitHub protect environment **npm**, require independent release reviewers,
prevent self-review where available, and restrict deployments to main. Protect
main with required PR review/CI. YAML alone DOES NOT configure reviewer protection;
missing external protection remains a release blocker.

Use GitHub-hosted runners (self-hosted is unsupported). Node 24 meets npm's
Node >=22.14 requirement; npm >=11.5.1 is checked. Publish gets only contents:read
and id-token:write; no PAT/NPM_TOKEN is needed. No token/JWT/config dumps or raw
credential responses are logged.

Current npm docs say newly created connections must publish successfully within
two days or expire. Connections cannot be edited: inspect and obtain owner
approval before replacing a mismatch; do not create days before an approved
release. After successful migration, separately approve restricting traditional
tokens and revoking obsolete credentials.


## Approval sequence
1. Review/merge PR and require green hosted CI; review runtime fixes separately.
2. Review dependency-audit findings; no automatic audit-fix churn is included.
3. Owner verifies npm trust and GitHub reviewer protection above.
4. Explicitly approve publication, then dispatch Publish on main with 0.5.6.
5. Verify registry version/dist-tag/provenance/integrity and clean consumer install.
   Tagging, announcements and production installation require separate approval.

Reference checked 2026-12-15: https://docs.npmjs.com/trusted-publishers/

## Local preparation evidence (2026-12-15)

npm ci --include=dev completed. Lint: 0 errors (32 warnings). Observed unit run:
384 passed, 4 failed across 2 files while runtime work was in progress:
three lifecycle-regressions recipe fixtures and remove-team-expanded missing
jobs-array expectation. These must be resolved by the runtime owner before
release. Bundled recipe guard, actual tgz extraction/import and manifest
mismatch negative checks passed.
Dependency audit reported 25 vulnerabilities (1 low, 12 moderate, 8 high, 4 critical).

Both workflow YAML files and scripts were locally parsed/syntax-checked; all four
workflow YAML documents parse. Actual GitHub-hosted execution and npm OIDC
publication remain untested and unauthorized. No audit fixes were applied.
