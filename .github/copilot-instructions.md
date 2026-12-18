# GitHub Copilot Instructions — Keyleaf

Follow `AGENTS.md` at the repository root (and scoped `*/AGENTS.md` files) as the single source of truth for Gitflow, contracts, architecture, UX invariants, and verification.

## PR Review Focus
- Reject direct commits to `main` or `develop`; feature/maintenance PRs target `develop`, and only `release/*` or `hotfix/*` target `main`.
- Flag unrequested edits to shared contracts/wire models (`AGENTS.md` Section 4), unrequested dependencies, leaked secrets, or UX invariant regressions (emojis, banned internal jargon, native `<select>`/`checkbox`/`range`).
- Require ADR-001 seam compliance, version parity via `scripts/bump-version.mjs`, and green `node scripts/verify.mjs` + `CI Gate`.
