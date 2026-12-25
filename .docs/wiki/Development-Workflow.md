# Development Workflow

How work on FormWav is done, checked and merged. The branch model, PR flow and tags are in `.docs/BRANCHING.md`; releases are in [[Releasing]].

## Conventions

- **Read the log first.** The reasoning behind each change lives in the code logs, newest first: `backend/HASHOUT_LOG.md`, `frontend/HASHOUT_LOG.md`, `native/HASHOUT_LOG.md`, `src-tauri/HASHOUT_LOG.md`, `android/HASHOUT_LOG.md` and the demos' logs. Read the entries for the area you change, and add an entry for your change.
- **No comments in code.** Explanations, rationale and removed code go in the HASHOUT log, not in source files.
- **Surgical edits.** Hand-made edits to existing files, one region at a time; no scripted rewrites of source.
- **One owner of the session.** Every edit is a command in `frontend/src/engine/document.ts`; interface modules dispatch and subscribe · see [[Session-Engine]].
- **Stable DOM, tokens, icons.** Patch in place; every colour and size from `frontend/src/styles/tokens.css`; inline `currentColor` SVG icons; no emoji; no sparkle icon for AI.
- **No claim that was not run.** If it was measured, give the number. `BUILD_NOTES.md` records what was run for each release and what was not.
- **Versions** are written with dots, `v2.48.1`; a release moves every version site together.
- **Names.** No competing product is named anywhere in the repository (code, strings in every language, logs, docs, commits); describe a feature by what it does. Licence notices of vendored code and the model providers the engine calls are kept.
- **Declined for patent risk:** content-aware scale and skin protection, in any form (see `NOTICE`).
- **Commits** of nodemode-ai's own work have one author and committer, `nodemode-ai <mackin@nodemode.ai>`. A contributor, and any chat or agent working for one, commits under the contributor's own name and GitHub email; nobody re-authors, re-signs, squashes or rebases another person's commits. No attribution trailers; `.claude/settings.json` keeps Claude Code's attribution off.
- **Markdown:** no em dash; times in US Eastern.

## The checks CI runs

`.github/workflows/checks.yml` runs on pull requests into `main`, on pushes to `main` and `compile_v*` (a push that changes only Markdown is skipped; a pull request always runs) and by hand. formcompiler releases a commit only when this workflow passed on it.

| Job | Runs on | What it checks |
|---|---|---|
| `interface` | Ubuntu, macOS, Windows | `npm ci`, `npm audit --audit-level=low`, `npm run build` (type check, then Vite) |
| `window smoke (F7)` | Ubuntu | Builds the engine with the core, the wasm core and the window, then `pytest frontend/tests/window` in Chromium |
| `engine and interface tests` | Ubuntu, macOS, Windows | `cargo test --locked` for the core, clippy (reported, not blocking), the MCP and ADM renderer venvs, the models the tests judge with (Linux, cached, may skip), `compileall`, `ruff check --select E9,F63,F7,F82`, `python scripts/notices.py --check`, `pytest tests` in `backend` |
| `interface tests in Firefox` | Ubuntu | `pytest tests/e2e` in Firefox with a silent PulseAudio sink; **not blocking** until its first green run |
| `desktop shell` | Ubuntu 24.04 | `cargo check --locked` of `src-tauri` with stand-in sidecars; clippy reported, not blocking |

`.github/workflows/wiki.yml` publishes `.docs/wiki/` to the GitHub wiki on pushes to `main` that touch it · see [[Home]].

`CONTRIBUTING.md` lists the same commands to run locally before opening a pull request.

## Other checks to run by hand

- `./formwav agents sync --check` after changing a tool, a skill or the dock.
- `python scripts/notices.py --check` after changing what ships.
- `backend/tests/test_engine.py` holds the version sites; run it after a version bump.

## Branches and pull requests

Branch from `main` (`fix/*`, `feature/*`, `docs/*`, `chore/*`), open a pull request into `main`, and merge with a merge commit. Details in `.docs/BRANCHING.md`.

## Related

[[Releasing]] · [[Troubleshooting]] · [[Architecture]]
