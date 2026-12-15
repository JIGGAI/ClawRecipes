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
Read-only GitHub API inspection during preparation returned zero environments
for this repository: the `npm` environment and reviewer protection still need
to be created by an authorized repository administrator before dispatch.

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

npm ci completed. Final isolated gate: 53 files / 390 tests passed; lint 0 errors
(32 warnings), bundled-recipe guard and actual archive/import verification passed.
Lifecycle fixtures and missing-inventory expectations are resolved.
Dependency audit reported 25 vulnerabilities (1 low, 12 moderate, 8 high, 4 critical).

Both workflow YAML files and scripts were locally parsed/syntax-checked; all four
workflow YAML documents parse. Actual GitHub-hosted execution and npm OIDC
publication remain untested and unauthorized. No audit fixes were applied.

## Additional clean consumer smoke

The artifact gate now also runs `node scripts/verify-clean-consumer.mjs`. Both
packages passed this separate clean consumer check locally. It installs
the actual tgz into a fresh temporary production-only dependency tree, with a
separate HOME/config/state and no inherited credentials. Dependency lifecycle
scripts are disabled deliberately. It imports the packed plugin; Kitchen also
prepares and closes Next without opening an HTTP listener. This checks packed
server/static/config availability without checkout devDependencies. It does not
validate native addon execution, real gateway registration, or live lifecycle
recovery. No real teams/configuration are used.
