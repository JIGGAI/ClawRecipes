# Reviewed npm release: 0.5.7

## Scope
Prepared only: no publish, tag, merge, dispatch, gateway restart or live config
changes. All changes require a reviewed PR. Registry checked by the release coordinator 2026-12-16: latest
0.5.6; 0.5.7 absent from all published versions. Recheck before release; this reserves nothing.

## 0.5.7 scope

A narrow removal-protection fix: only normalized `main` is protected. Scaffolded
instances, including `development-team` and other builtin recipe names, follow
the existing validated plan/confirmation/ownership/recovery path. Bundled recipe
assets, workspace recipes and unrelated teams/jobs are not deletion targets.
No live CLI smoke, installed package changes or live team/config changes are
authorized by this preparation. Parent/coordinator owns PR and hosted CI.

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
- Environment: this workflow declares **none**. Verify the existing npm connection
  matches that identity; do not add an environment or replace a connection blindly.
- Allowed actions: enable **npm publish**. Stage-only does not authorize this
  workflow. Dist-tag management permission is not required.

Historical workflow inspection: Recipes commit 5781eff used publish.yml with no environment, but published using NPM_TOKEN. That history does NOT prove Recipes already has an OIDC trusted publisher.
The newly proposed mandatory environment npm has been removed; no account-side
settings were changed. Git history proves configuration, not successful run or
current npm trust. Prior publication reportedly worked; the latest reported
version mismatch must be distinguished from authentication failures.

Before dispatch an owner must verify the exact existing npm publisher connection
(repository, workflow, optional environment and publish permission), and an
independent external release-approval guard. Protect main with required PR
review/CI and restrict who can dispatch publication. Manual dispatch and comments
in YAML are NOT independent approval enforcement. If policy requires a protected
GitHub environment, agree its name and reviewer protection first and coordinate
both workflow and npm trust changes in a separately reviewed change. Do not infer
that an environment named npm exists or is required. Prior read-only inspection
reported zero environments; current account settings and sufficient approval
enforcement remain unverified and are release blockers, not settings to invent.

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
3. Owner verifies existing npm trust and an independent external approval guard above.
4. Explicitly approve publication, then dispatch Publish on main with 0.5.7.
5. Verify registry version/dist-tag/provenance/integrity and clean consumer install.
   Tagging, announcements and production installation require separate approval.

Reference checked 2026-12-15: https://docs.npmjs.com/trusted-publishers/

## Earlier local preparation evidence (2026-12-15; superseded by final rerun)

npm ci completed. Final isolated gate: 53 files / 390 tests passed; lint 0 errors
(32 warnings), bundled-recipe guard and actual archive/import verification passed.
Lifecycle fixtures and missing-inventory expectations are resolved.
Dependency audit reported 25 vulnerabilities (1 low, 12 moderate, 8 high, 4 critical).

Both workflow YAML files and scripts were locally parsed/syntax-checked; all four
workflow YAML documents parse. Actual GitHub-hosted execution and npm OIDC
publication remain untested and unauthorized. This is earlier evidence, not the final dependency/security gate.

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

## Version mismatch regression gate

`node --test scripts/release-version-regressions.mjs` checks reviewed-input, package,
lock top-level, lock root and plugin mismatches plus actual tarball package/plugin/
name mismatches. Validation runs before npm ci in Publish and before prepack in
the release/artifact verifier, so manifest synchronization cannot conceal stale
versions. RELEASE_VERSION is retained throughout the publish job; the exact tgz
is verified again immediately before publish with lifecycle scripts disabled.
No historical success or current npm authorization is inferred from these tests.

## Previous 0.5.6 security remediation gate

The full unmodified release-check.mjs passed after remediation: 54 test files / 414 tests, zero lint errors, version regression checks, build, actual archive verification and isolated production-only clean consumer smoke. No live lifecycle recovery or OIDC publication is established. See docs/dependency-security.md for time-specific audit evidence and development-only limitations.

## 0.5.7 local gate evidence (2026-12-16)

- Node 24.22.3 / npm 11.19.1; `HUSKY=0 npm ci --include=dev` passed.
- Unmodified isolated `node scripts/release-check.mjs` passed: 13 version
  regressions, 55 Vitest files / 427 tests, lint (0 errors / 33 warnings), bundled
  recipe guard, rebuild, actual packed archive/import and clean production-only
  consumer smoke. Package/lock/plugin are synchronized at 0.5.7.
- Separate isolated `npm run test:coverage` and `npm run smell-check` exited 0.
  Coverage reported 53.06% statements/lines, 71.73% branches, 77.24% functions.
  The existing top-level coverage configuration does not enforce the documented
  thresholds in this Vitest run; no claim of meeting those thresholds is made.
- Installation audit reported 28 findings (1 low, 15 moderate, 8 high, 4 critical).
  This supersedes older zero-finding evidence for release review; no dependency
  changes or automatic fixes are included in this narrow patch.
- All removal calls used mocked runtime/config/cron APIs and temporary fixtures.
  No live CLI smoke, live teams/agents/config, installed packages, publication,
  tags or remote writes were performed. Hosted CI and owner release approval
  remain separate gates.
