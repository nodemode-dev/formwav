---
name: setup
description: "Connects formwav's MCP server to Claude Code, Codex, Cursor, Antigravity or Claude Desktop, over stdio or Streamable HTTP, and troubleshoots tools that do not appear or calls that fail. Load when setting up formwav with an agent or when its tools are missing."
---

# Setup

## Purpose

Get the 37 tools in front of the agent. Inside a formwav checkout nothing needs setting up: the repository's `.mcp.json` (Claude Code), `.codex/config.toml` (Codex, trusted project) and `.cursor/mcp.json` (Cursor) already register this server, and `.agents/skills/formwav-harness` mirrors this skill for agents that do not read `.claude`. The server is `backend/formwav_mcp/serve` in the formwav repository: it starts from any working directory, speaks stdio by default, and Streamable HTTP on 127.0.0.1:8061/mcp with `--http`. It reaches formwav's engine at `FORMWAV_ENGINE` (default http://127.0.0.1:8060), so formwav must be running.

## The quickest way

In formwav, Settings > Agents adds formwav to Claude Code, Codex, Cursor, Antigravity or Claude Desktop in one click, merging into the client's own configuration beside its other servers and keeping the previous file as a backup; it also shows each client's exact text to copy. Restart the client afterwards. In the installed desktop app the stdio command is the app's own engine with `--mcp-stdio`, which relays to the running app's session tools (the window's 39, which the open-session tools here also reach) and gives the 37 tools here when the app is closed; Claude Code connects to the app over HTTP at `/mcp` instead.

The command by hand is `formwav-engine run mcp` in the installed app and `./formwav run mcp` in a checkout: the 37 tools, listed with FormWav open or closed. `run mcp --check` prints one line with the version and the number of tools.

## Per client, by hand

Replace FORMWAV with the path to the formwav repository.

- **Claude Code:** `claude mcp add formwav -- FORMWAV/backend/formwav_mcp/serve`. Over HTTP instead: start `serve --http`, then `claude mcp add --transport http formwav http://127.0.0.1:8061/mcp`.
- **Codex:** in `~/.codex/config.toml`, a table `[mcp_servers.formwav]` with `command = "FORMWAV/backend/formwav_mcp/serve"`.
- **Cursor:** in `.cursor/mcp.json` of the project (or the user's), `{"mcpServers": {"formwav": {"command": "FORMWAV/backend/formwav_mcp/serve"}}}`.
- **Antigravity** (Google's `agy` program): the same `mcpServers` entry, with `"args": []`, in `~/.gemini/config/mcp_config.json`.
- **Claude Desktop:** the same `mcpServers` entry in `claude_desktop_config.json`.

Then call `formwav_status`: it answers with the engine's version when everything is connected.

## Agents inside formwav (2.46.0)

- **The dock:** Claude Code, Codex, OpenCode, Grok Build, Cursor, Antigravity and Ollama each get a tab when the program is on this computer, already connected with a token of its own; a missing one shows its install line. OpenCode reads its tab's server from `opencode.json` in formwav's agent folder. Ollama's tab chats with the model chosen for Ollama in Preferences, Keys and Models; it has no MCP.
- **The in-app agent's provider:** Preferences, Keys and Models picks OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or the person's own OpenAI-compatible address, with a model and key. A turn that fails with "choose a model" or "has no usable address" is fixed there, by the person.
- **Android:** there is no dock and no terminal. The in-app agent works with any provider; Claude Code, Codex, OpenCode and Grok Build start in Termux when Termux has them, from Preferences, Agents, which otherwise shows the two Termux setup steps. Plug-ins in desktop formats do not exist there.

## When it does not work

Work through `checklists/connection-troubleshooting.md` in order. The first two steps resolve most cases and neither is a skill problem.
