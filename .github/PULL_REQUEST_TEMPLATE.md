## Summary
<!-- Describe WHAT changed and WHY in 2-4 crisp bullet points. -->
-

## Gitflow & Scope
- **Target branch:** `develop` (features/fixes/chores) or `main` (`release/*`, `hotfix/*` ONLY)
- **Surfaces touched:**
  - [ ] `web-canvas/`
  - [ ] `android-app/`
  - [ ] `chrome-extension/`
  - [ ] `tests/e2e/`
  - [ ] `docs/` / `.github/` / `.agents/` / `scripts/`
- **Hot/contract files touched?** (`types.ts`, `android-app/core-model/`, `WorkspaceShell.tsx`, `tokens.css`, `editor.css`, `ux-rules.ts`):
  - [ ] No
  - [ ] Yes (explain compatibility & pairing below)

## Verification Evidence (Fresh Command Output)
<!-- Paste actual output from `node scripts/verify.mjs` (never claim without running). -->
```text
$ node scripts/verify.mjs
```

## Vibe-Coding & Human Review Checklist
- [ ] Rebased onto latest `origin/develop` (or `origin/main` for hotfix) with no unresolved conflicts
- [ ] Followed `AGENTS.md` + relevant scoped `AGENTS.md` (no emojis, no banned jargon, no native `<select>`/`checkbox`/`range`, line ceilings respected)
- [ ] No unrequested dependencies, secrets, or drive-by edits outside task scope
- [ ] Human author reviewed the full diff (especially security, sanitizers, wire contracts, and CI/hooks)
