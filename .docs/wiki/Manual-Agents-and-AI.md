# Manual: Agents and AI

FormWav works with AI in three ways: the **Agent column** in the window, the **terminal dock** where your own agent programs run, and **outside agents** that connect over MCP. All of them change the session through FormWav's own commands, so every change shows in History and undoes like your own. Local models (transcription, speech, separation, singing and others) run on this computer once you install them.

## The Agent column

View > Agent shows it on the right.

- Type in **Ask, or describe how it should sound** and press Enter (Shift Enter adds a line; Cmd or Ctrl / asks from anywhere). **Send** and **Stop** start and stop a run.
- Suggestions such as **Clean up the dialogue** and **Even out the voices** start common jobs.
- **Undo run** undoes every change the last run made. **New** clears the conversation.
- **History** lists every edit in the session, yours and the agent's; click one to go back to it.
- The column can use Claude Code with your own Claude login when the `claude` program is on this computer.

### Choosing the provider

Preferences, Keys and Models sets where the agent's model runs: OpenCode, OpenCode Go, Anthropic (the default), OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio, or a provider of your own that speaks the OpenAI API. Each has its address, model (**List models** asks the provider) and key. Keys stay in the system's password store, or an encrypted file only you can read, and go only to that provider.

### Local models

Preferences, Models on this computer lists each model the engine can run here, with its download size and about how long it takes at 50 and 200 Mbit/s, then Install, Remove and the space installed models take. Nothing is downloaded until you choose Install.

## The terminal dock

View > Show Terminal (Cmd J) opens the dock at the bottom or the right. Its tabs:

| Tab | What it is |
|---|---|
| Shell | A terminal in FormWav's folder |
| Chat | A chat with Claude Code, inside the dock (View > Chat with Claude, Alt Cmd J) |
| Claude Code | Your own Claude Code, already connected to FormWav (View > Claude Code, Shift Cmd J) |
| Codex, OpenCode, Grok Build, Cursor, Antigravity | Your own installs of those programs, each connected with a token of its own |
| Ollama | A chat with the model chosen for Ollama in Preferences |

View > New Terminal opens another shell. A program that is not installed shows an **Install** button in the dock's More agents, which runs its maker's own install command in a new tab, with the command shown.

A short tour shows the first time the dock opens, and never by itself again. Preferences, Agents, **Show agent dock tour again** brings it back.

## Outside agents

Agents outside the window (Claude Code in your own terminal, Codex, Cursor, Antigravity, Grok Build, Claude Desktop) connect through FormWav's MCP server. Settings > Agents adds FormWav to each of them for your user account in one click.

The first time an outside agent reaches the open session, the window asks: **Allow** (until FormWav stops), **Always allow** (kept) or **Block** (outside agents are refused until FormWav stops). Only the window can change that choice later (Preferences, Agents). The dock's own tabs are not asked, but Block stops them too. FormWav's window must be open for agents to edit the session.

## Extensions

The **Extensions** menu lists each installed extension's commands, then Extensions panel, Reload extensions and Manage in FormPortal. Extensions are installed through FormPortal. The first time an extension opens or runs, FormWav lists what it asks for, with Allow and Not now. Everything an extension changes is one undo step.

## Related

[[User-Manual]] · [[Manual-Settings]] · [[Agents-and-MCP]] (for developers)
