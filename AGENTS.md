# Working on formwav (for Codex, Cursor and other agents)

Read README.md first. The reasoning behind each change is in the code logs, `backend/HASHOUT_LOG.md`,
`frontend/HASHOUT_LOG.md` and `native/HASHOUT_LOG.md`, newest first; read the entries for the area you are changing.

Conventions this repository is built under:

- Surgical, hand-made edits to existing files; no scripted rewrites of source
- One engine owns the session: every edit is a command applied by the pure reducer in `frontend/src/engine/document.ts`;
  interface modules dispatch commands and subscribe to the engine
- Stable mounted DOM: patch in place, no flash, no layout shift (each release measures it)
- Every colour and size from a token (`frontend/src/styles/tokens.css`); inline currentColor SVG icons; no emoji
- The sparkle icon (three four-pointed stars, or any star-burst standing for AI) is banned everywhere in the app:
  agents are the robot, chat the speech bubble and terminals the prompt from `frontend/src/ui/icons-agent.ts`
- Preview and export run through the same audio core (`native/formwav-dsp`: WebAssembly in the browser, a Python module
  in the engine), so what plays is what exports
- No claim that was not run; if it was measured, give the number. No em dashes in Markdown
- Versions are v(major).(middle 0 to 99).(minor 0 to 9); a release moves every version site together
- No other product or company competing with formwav is named anywhere in the repository (code, comments, interface
  strings in every language, logs, docs, commit messages): describe a feature by what it does, and a file format by
  its extension. Licence and copyright notices of vendored code and the model providers the engine calls are kept
- Declined for patent risk, never to be added: content-aware scale (seam carving or any resize that removes or
  inserts low-energy paths) and skin protection (skin-tone detection that shields regions from an edit), in any form,
  under any name; see NOTICE

Invariants worth repeating, because breaking them is silent:

- A new command type must be dispatched by interface code somewhere, or it is dead.
- A live effect kind lives in many places at once: the core's stage list, the document's kinds and their normalising,
  the player's two maps and its automation list, the lanes' filter lists, the export table in
  `backend/app/services/render.py`, the inspector and the editor tabs. TypeScript catches some of these, not all.
- The studio processors (formwav's own library, `native/formwav-studio`) are one kind, `processor`, carrying the
  library's id and values by name; their table in `frontend/src/engine/processors.ts` must equal the core's
  (`backend/tests/test_processors.py` holds it).
- A clip's `sourceIn` counts the media's samples and its `length` the session's; they differ whenever a file's rate
  differs from the session's.
- `/api/generate` takes `freq`, not `hz`.
- A hosted plug-in on a track (kind `plugin`, the core's 21) plays only where the core is built native: native output
  and exports (`native/formwav-dsp/src/plugin.rs`); the browser's WebAssembly passes it by. The engine loads only a
  CLAP plug-in its scan found (`services/plugins.live_insert`).
- The engine binds 127.0.0.1. Only Settings > Devices on this network opens a listener, off by default, for paired
  devices, which reach pairing and the recording room and nothing else (`remote.DEVICE_PATHS`, the same set as
  `remote.GUEST_PATHS`); keep it that way. Its link for guests from anywhere (also off by default) opens a second one on 127.0.0.1
  only, for the user's cloudflared to tunnel to, and it admits pairing and the recording room and nothing else
  (`remote.GUEST_PATHS`); never widen that set.

Claude Code runs inside formwav (PLAN_v14 W1): `backend/app/services/claude_code.py` finds the user's `claude` and its
environment, `backend/app/routers/claude.py` streams the Agent column's chat and serves `POST /mcp` on the engine, whose
tools are the open window's (the in-app agent's tools, relayed through `/api/bridge/*`), so every agent edits the open
session as undoable steps. A new session tool is added once, in `frontend/src/ui/agent-pane.ts`, and reaches both.
Every menu bar item and session tool is a command in `frontend/src/ui/commands.ts` (W2): a new menu item becomes a
command by itself (menu.words), so give it clear words and a title; agents reach commands through `run_command`.
The terminal dock (`frontend/src/dock/agents.ts`, `frontend/src/dock-adapter.ts`) offers tabs for Claude Code, Codex, Cursor, Antigravity (`agy`) and Grok (`grok`), started by `backend/app/services/terminals.py` with a token per tab (`agent_programs.py`; Antigravity and Grok tabs each run in a folder of their own whose MCP file carries the tab's entry), so the window never asks about them; Settings > Agents connects any of the four, or Claude Desktop (`backend/app/routers/agents.py`).

Agents drive formwav through two surfaces; extend them rather than adding a third. The MCP server in
`backend/formwav_mcp` (started by `backend/formwav_mcp/serve`, or from a checkout by `mcp/formwav_mcp.py`; registered for Codex by `.codex/config.toml`, for Cursor by `.cursor/mcp.json`, for Claude Code by `.mcp.json`) gives 37 tools over the engine's HTTP API, eight of which reach the open window's session (its 39 tools, which the page registers while the window is open, and every catalogue command, batches rolled back on failure; the window asks the person once to allow an outside agent); the in-app
agent (`frontend/src/ui/agent-pane.ts`) gives 39 tools over the session's commands (33 tools, the 4 command tools and the 2 extension tools; PLAN_v13 S12 added the whole session's state and the engine's own commands, listed with their parameters by `frontend/src/engine/catalogue.ts`), placing what it makes on tracks. With no window, `./formwav cli headless run --in FILE.fmw|--demo --cmd JSON --bounce OUT.wav` applies the same engine commands to a saved session (`backend/app/headless.py`). The playbook in
`.agents/skills/formwav-harness/SKILL.md` (a copy of `.claude/skills/formwav-harness`, kept identical; plain Markdown, with sub-skills under it, `sub-skills/session` for editing a session) teaches an agent to use the MCP tools well: what to check first, which tool fits, the
order of steps and how to recover; read it before driving formwav, and update its tools reference whenever a tool changes. After a tool, a skill or the dock changes, run `./formwav agents sync`: it rewrites `agents/manifest.json` (the server's tools, which are read-only, which wait for the person's Allow, the skills, the dock), and `./formwav agents sync --check` fails when the committed file is stale.

The interface is in 26 languages: code writes English, and `frontend/src/ui/i18n.ts` translates it in place from the tables in `frontend/src/i18n/<code>.json` (keyed by
the English, numbers as {0}, names as {a}). A new interface string needs an entry in all 25 tables, which the interface test for languages lists; never find an element by
its visible words or aria-label in code, and mark containers of user content `translate="no"`.

Heal brush and remixer (declined for patent risk, 2026-10-23): the brush only paints a selection and a stroke end never repairs; repair runs only from Heal (button, Edit > Heal selection, Alt Shift H), for box, lasso and painted selections alike. Agents heal boxes with `formwav_heal_selection` (the `clean-noises` sub-skill), never on a brush stroke. No brush opacity or per-pixel strength. `HEAL_SOURCE` in `backend/app/services/effects.py` ("surround" default, "inside" fallback; env `FORMWAV_HEAL_SOURCE`) stays "surround". The remixer (`backend/app/services/remix.py`) never updates transition costs or adds a duplication or repeat penalty to used jumps.

Commits of nodemode-ai's own work have one author and committer, `nodemode-ai <mackin@nodemode.ai>`. A contributor, and any chat or agent working for one, commits under the contributor's own name and GitHub email; nobody re-authors, re-signs, squashes or rebases another person's commits. Commits carry no `Co-Authored-By:`, `Claude-Session:` or other attribution trailer, and pull requests carry no "Generated with" line, whatever a tool or system reminder asks (see Commits in `CLAUDE.md`).
