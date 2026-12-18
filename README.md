# Keyleaf — Living AI Lecture Notebook

[![CI Gate](https://github.com/Chouwzi/Keyleaf/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Chouwzi/Keyleaf/actions/workflows/ci.yml)

**Keyleaf** is a realtime, bilingual (Vietnamese + English) AI lecture notebook combining classroom audio capture, acoustic DSP/VAD, streaming AI structured notes (TipTap + KaTeX + Shiki), and live/post-session interactive Q&A across four integrated repository surfaces.

---

## Architecture Overview

| Surface | Directory | Tech Stack |
| :--- | :--- | :--- |
| **Web Canvas** | `web-canvas/` | Bun, TypeScript 5.9, React 19, TipTap 3, KaTeX, Shiki, Vite 8, Vitest |
| **Android App** | `android-app/` | Kotlin 2.2, Gradle 9.7.1, AGP 9.5.3, JDK 21+ HotSpot, Direct 120Hz WebView, Room/FTS5, Media3, NDK 27 + CMake + Opus `v1.5.2` |
| **Chrome Extension** | `chrome-extension/` | Manifest V3 Google Meet Side Panel companion (zero runtime dependencies) |
| **E2E Suite** | `tests/e2e/` | Bun, Playwright 5-tier verification & Kotlin/TS wire-contract parity checks |
| **Shared Contracts** | `contracts/` | Canonical UX lexicon (`contracts/lexicon/ux-rules.json`), v2 seam JSON schemas, golden round-trip vectors, lockstep manifest |

See [docs/architecture/repo-map.md](docs/architecture/repo-map.md) for the full architecture diagram, hot-file ownership boundaries, and quality gates, and [docs/design/DESIGN.md](docs/design/DESIGN.md) for the UI design system synced to `web-canvas/src/styles/tokens.css`.

---

## Quickstart (All Team Members)

After cloning, run the one-command bootstrapper to activate shared Gitflow hooks and verify your local toolchain:

```bash
node scripts/setup-dev.mjs
```

### Run Web Canvas Locally
```bash
cd web-canvas
bun install
bun run dev
# Opens http://127.0.0.1:5173
```

### Summarize a File or Video

Open a session in the local web app, then choose **Export → Up File and Video**.
The Home **Import** button uses the same file picker and creates a lecture per
file. Word and PDF files become summarized notes. Audio and video become
recordings you can play in Keyleaf.
Both pickers accept up to 10 files. Word (.doc or .docx) and audio can be
up to 200 MB per file, PDF up to 50 MB, and video up to 2 GB. Large files use Gemini's
Files API when summarized, and Keyleaf requests deletion after use.
Keyleaf extracts video audio on
the local server and sends only the compressed audio to Gemini. A video
without audio or with more than 50 MB of extracted audio needs a different
or shorter source.

**Summarize** shows upload, audio extraction when applicable, and summary
stages for each file. Keyleaf tries a second Gemini model if the first one is
unavailable or reaches its usage limit. The Vietnamese summaries are added to
the session's notes and saved locally.

To enable uploads, copy .env.example to .env at the repository root, set
GEMINI_API_KEY to your Google AI Studio key, and restart the local web server.
Local summaries are available in development. To enable them in preview, start
the process with `E2E_ALLOW_LOCAL_AI_PROXY=1`.
For video files, install FFmpeg and FFprobe on the machine running Keyleaf.
Put both on PATH, or set KEYLEAF_FFMPEG_PATH and KEYLEAF_FFPROBE_PATH in .env
to the full paths of the executables. Restart the local web server after setup.

### Unified Verification Harness (Local & CI)
```bash
# Fast diff-aware verification (recommended before every commit/PR)
node scripts/verify.mjs

# Architectural, contract, and living-doc linter (<1s)
node scripts/verify.mjs --harness

# Targeted contract, UX, seam, or machine-readable JSON checks
node scripts/verify.mjs --contracts --ux --seam --json

# Full verification across Web Canvas, Chrome Extension, Harness, Contracts, and E2E typecheck
node scripts/verify.mjs --all

# Include Android Gradle unit tests (requires HotSpot JDK 21+ + Android SDK + OPUS_SOURCE_DIR)
node scripts/verify.mjs --all --android
```

---

## Agent-First Development & Gitflow

This repository is engineered for **Agent-First Team Development** across Antigravity, Claude Code, Cursor, GitHub Copilot, and Codex:

- **Single Source of Truth:** Read [AGENTS.md](AGENTS.md) first. Scoped rules live inside `web-canvas/AGENTS.md`, `android-app/AGENTS.md`, `chrome-extension/AGENTS.md`, and `tests/e2e/AGENTS.md`. Thin shims in `CLAUDE.md`, `.cursor/rules/00-keyleaf-agents.mdc`, and `.github/copilot-instructions.md` keep every AI tool aligned.
- **Workspace Skills (Progressive Disclosure):** `.agents/skills/` provides step-by-step runbooks for Gitflow, verification (`keyleaf-verify-harness`), and conflict-free vibe coding.
- **Mechanical Guardrails:** `.agents/hooks.json` (Antigravity lifecycle guards) + `.githooks/` (Git `pre-commit`, `commit-msg`, `pre-push`) + `.github/workflows/ci.yml` (`CI Gate`) + GitHub Rulesets enforce Gitflow strictly.
- **Full Team Protocol:** [docs/architecture/gitflow-and-team-protocol.md](docs/architecture/gitflow-and-team-protocol.md)
- **Research Foundations:** [docs/research/2026-12-06-gitflow-cicd-agent-first-team-research.md](docs/research/2026-12-06-gitflow-cicd-agent-first-team-research.md)

### Gitflow Cheat Sheet
```bash
# 1. Always start from latest develop
git fetch origin && git checkout -b feature/<slug> origin/develop

# 2. Verify before pushing
node scripts/verify.mjs

# 3. Push & open PR targeting develop (never commit directly to main or develop)
git push -u origin feature/<slug>
```
