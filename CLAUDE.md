@AGENTS.md

# Keyleaf — Claude Code Quick Pointers

- Load workspace runbooks on demand from `.agents/skills/` (`gitflow-team-workflow`, `keyleaf-verify-harness`, `vibe-safe-collaboration`).
- Consult `docs/architecture/repo-map.md` for surface topology, hot-file boundaries, and quality gates.
- Read the scoped guide (`web-canvas/AGENTS.md`, `android-app/AGENTS.md`, `chrome-extension/AGENTS.md`, `tests/e2e/AGENTS.md`) before editing any surface.
- Run `node scripts/verify.mjs` and inspect fresh output before committing or opening a pull request.
