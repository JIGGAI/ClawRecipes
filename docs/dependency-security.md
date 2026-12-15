# Dependency security — 2026-12-15

Live npm registry metadata and audit advisories checked on Linux arm64, Node 24.22.3 / npm 11.19.1. Results are time-specific, not a guarantee against unknown vulnerabilities.

Audit commands: `npm audit --include=dev` and `npm audit --include=prod --omit=dev`. Explicit include=prod matters: configured include=dev otherwise takes precedence over omit=dev.

## Remediation and audit

yaml 2.8.2 → 2.9.1 exceeds the 2.8.3 fix for stack overflow on deeply nested YAML (GHSA-48c2-rrv3-qjmp).

Full audit: **0 findings**. Production audit: **0 findings**. No remaining development-only advisories in this snapshot.

## Isolated compatibility

Temporary tracked-source copy, fresh npm ci --include=dev --ignore-scripts, NODE_ENV=test. No live OpenClaw configuration changed.

- Vitest: 54 files / 414 tests passed.
- Plugin esbuild bundle: passed.
- Packed-artifact/consumer checks remain separate release gates; not claimed by this dependency change.
