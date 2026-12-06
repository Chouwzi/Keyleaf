# GitHub Copilot Instructions — VoiceNote

Follow `AGENTS.md` at the repository root as the single source of truth for Gitflow, architecture, UX invariants, and verification.

## Key Reminders for Copilot & PR Reviews
- Never suggest committing or pushing directly to `main` or `develop`. Feature work targets `develop`; only `release/*` and `hotfix/*` target `main`.
- Check scoped instructions before editing or reviewing files: `web-canvas/AGENTS.md`, `android-app/AGENTS.md`, `chrome-extension/AGENTS.md`, `tests/e2e/AGENTS.md`.
- Flag any unrequested modification to shared wire-contract files (`web-canvas/src/bridge-client/types.ts` or `android-app/core-model/`), any emoji or banned engineering jargon in UI/extension strings, any native `<select>`/`checkbox`/`range`, any broken version parity across the 4 version files, or any hardcoded secrets.
- Every PR must pass `node scripts/verify.mjs` locally and `CI Gate` on GitHub Actions.
