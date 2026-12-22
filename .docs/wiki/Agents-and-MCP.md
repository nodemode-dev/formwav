# Agents and MCP

Agents drive FormWav through two surfaces, and every edit they make is an ordinary undoable command on the open session. The **MCP server** in `backend/formwav_mcp/` gives 37 tools over the engine's HTTP API, eight of which reach the open window's session. The **in-app agent** in `frontend/src/ui/agent-pane.ts` gives 39 tools over the session's commands, and the engine serves those same tools at `/mcp` for outside programs. The window must be open for session tools, because the commands run in it. A terminal dock in the window runs the person's own agent programs, each already connected with a token of its own.

## Layout

| Path | What lives there |
|---|---|
| `backend/formwav_mcp/server.py` | The MCP server: 37 `formwav_*` tools, stdio by default, `--http` for Streamable HTTP on 127.0.0.1:8061/mcp |
| `backend/formwav_mcp/serve` | Starts the server from any working folder with its own venv (made by `backend/oc_install`) |
| `mcp/formwav_mcp.py`, `mcp/oc_install` | The same server from a checkout, with that venv or one `mcp/oc_install` makes |
| `backend/app/routers/claude.py` | `POST /mcp` on the engine (the window's tools), the window bridge `/api/bridge/catalogue`, `/api/bridge/next`, `/api/bridge/result`, consent, the Agent column's Claude Code chat |
| `frontend/src/ui/agent-pane.ts` | The in-app agent: its tools, its run loop, Undo run; a new session tool is added here once and reaches both surfaces |
| `frontend/src/engine/catalogue.ts`, `frontend/src/ui/commands.ts` | Engine commands and registry commands that agents list and run |
| `backend/app/providers.py`, `backend/app/routers/agent.py` | The in-app agent's provider: Anthropic by default, OpenCode, OpenCode Go, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or any OpenAI-compatible address |
| `frontend/src/dock/`, `frontend/src/dock-adapter.ts` | The shared dock module (`CONTRACT.md`, module version 2.3.1) and formwav's adapter |
| `backend/app/services/terminals.py`, `agent_programs.py`, `agent_lookup.py`, `winpty_relay.py` | Terminal tabs, the agent programs and the family's shared finder, the Windows shell relay |
| `backend/app/routers/agents.py` | Settings > Agents: adds formwav's MCP to a client's user configuration, with a `.bak` of the file |
| `.mcp.json`, `.codex/config.toml`, `.cursor/mcp.json` | This repository's own MCP wiring (stdio, `backend/formwav_mcp/serve`) |
| `.claude/skills/formwav-harness/` | The operating skill: `SKILL.md`, `EVALS.json` and sub-skills `clean-noises`, `development`, `harness-director`, `session`, `setup`, `tools`, `workflows`; `.agents/skills/formwav-harness/` is an identical copy |
| `agents/manifest.json`, `scripts/agents.py` | The family agent manifest and the script that writes it |

## Connecting a client

The command is the same everywhere: `formwav-engine run mcp` in the installed app, `./formwav run mcp` (or `formwav.bat run mcp`) in a checkout. It lists the 37 tools with FormWav closed, and opens the installed app when a tool needs it. `run mcp --check` prints one line with the version and the number of tools.

| Client | How |
|---|---|
| Claude Code | In this repository `.mcp.json` is already wired. Elsewhere, Settings > Agents runs `claude mcp add --scope user formwav` (HTTP to the engine's `/mcp` from a checkout, the stdio server in the desktop app), or `./formwav claude` starts it on the engine's HTTP `/mcp` |
| Codex | `.codex/config.toml` here; Settings > Agents merges a `[mcp_servers.formwav]` table into `~/.codex/config.toml` |
| Cursor | `.cursor/mcp.json` here; Settings > Agents writes `~/.cursor/mcp.json` |
| Antigravity | Settings > Agents writes `~/.gemini/config/mcp_config.json` |
| Grok Build | Settings > Agents merges `[mcp_servers.formwav]` into `~/.grok/config.toml` |
| Claude Desktop | Settings > Agents writes its desktop configuration file |
| OpenCode | No Settings entry; the dock's OpenCode tab gets an opencode.json file, written at run time in its agent folder, naming formwav's MCP through environment substitution, so the file holds no token |
| VS Code and any other client | Settings > Agents shows the stdio entry to paste |

## How it works

The first time an outside agent reaches the open session (formwav's own command line counts as one), the window asks: Allow (until formwav stops), Always allow (kept in agents.json in the engine's data folder, sealed by `backend/app/core/seal.py` with a key in the system password store, so a hand edit reads as ask) or Block. Only the window can change the choice, and Block also stops the dock's agent tabs. Approval-gated tools wait for that answer; `agents/manifest.json` lists which tools are read-only and which are gated.

The dock offers shell tabs, Chat and tabs for Claude Code, Codex, OpenCode, Grok Build, Cursor, Antigravity and Ollama. Each program tab is started by `backend/app/services/terminals.py` with a token made for that tab, passed in its environment or a file only the user can read, never on its command line, so the window does not ask about it. A missing program gets an Install button that runs its maker's own install command in a new tab. Ollama's tab chats with the model chosen in Preferences.

With no window, `./formwav cli headless run --in FILE.fmw --cmd JSON --bounce OUT.wav` applies engine commands to a saved session.

## The contract

1. Extend the two surfaces; never add a third. A new session tool goes in `agent-pane.ts` once.
2. After a tool, a skill or the dock changes, run `./formwav agents sync`; `./formwav agents sync --check` fails on a stale manifest. Update the skill's tools reference whenever a tool changes, and keep `.agents/skills/` identical to `.claude/skills/`.
3. An agent's credential is never accepted for the dock's routes; the dock is the person's.
4. Agents heal boxes with `formwav_heal_selection`, never on a brush stroke.

## Gotchas

- `agents/manifest.json` lists seven dock tabs (chat, terminal, claude, codex, cursor, antigravity, grok); the dock also offers OpenCode and Ollama.
- On Android the dock offers Chat, Ollama and whichever of Claude Code, Codex, OpenCode and Grok Build Termux has · see [[Android]].
- A Windows terminal is PowerShell: tests that type POSIX shell commands skip there.

## Related

[[Architecture]] · [[Session-Engine]] · [[Extensions]] · [[Engine-Service]]
