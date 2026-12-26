# Architecture

FormWav has one owner of the open session: the window. Every edit is a command applied by the pure reducer in `frontend/src/engine/document.ts`, and the window keeps the undo history. The engine (`backend/`) is a local service the window calls for what a browser cannot do: store media and sessions, run offline effects and local models, render exports, open native audio and host plug-ins. Agents reach the same session through the engine, which relays their calls to the open window, so every agent edit is an ordinary undoable command.

## Top-level folders

| Path | What lives there |
|---|---|
| `frontend/` | The window: vanilla TypeScript and Vite, `frontend/src/engine/` (session model and reducer), `frontend/src/ui/` (panels), `frontend/src/audio/` (player and recorder worklets), `frontend/src/dock/` (agent dock), `frontend/src/i18n/` (25 translation tables) |
| `backend/` | The engine: FastAPI app in `backend/app/`, the MCP server in `backend/formwav_mcp/`, the headless runner, `backend/formwav_cli.py`, the desktop entry, tests in `backend/tests/` |
| `native/` | Rust and C: the audio core `formwav-dsp`, the studio processors `formwav-studio`, the plug-in host `formwav-host` (`fwhost`), `formwav-lv2` (`fwlv2`), `formwav-nyquist` (`fwnyq`), `formwav-vamp` (`fwvamp`) and `formwav-clap` (the repair tools as CLAP plug-ins) |
| `src-tauri/` | The Tauri 2 desktop shell around the frozen engine and the built window |
| `android/` | The Android shell: a WebView over the engine run by Chaquopy |
| `mcp/` | Runs the MCP server from a checkout (`mcp/formwav_mcp.py`) |
| `agents/` | `manifest.json`, the family's agent manifest written by `./formwav agents sync` |
| `.claude/skills/formwav-harness/` | The operating skill for agents; `.agents/skills/` holds an identical copy |
| `setup/` | `formsync.py` (the shared library that lines takes up by their sound, fetched into `backend/vendor/` as `backend/formsync.json` pins it), `build_android`, `android_wheels.py`, `notices_android.py` |
| `scripts/` | `agents.py`, `notices.py` (third-party notices), demo media and drum kit generators |
| `demo/`, `demos/` | Three offline browser demos (Mix, Repair, Produce) |
| `docs/` | `EXTENSIONS.md` and the README images |
| `spikes/audio/` | An early audio spike crate, still carrying a version site |

## The parts

| Part | Source | Role |
|---|---|---|
| Session engine | `frontend/src/engine/` | The session document, the reducer, snapshot undo of 200 steps, the command catalogue · [[Session-Engine]] |
| Interface | `frontend/src/ui/`, `frontend/src/audio/` | Panels, lanes, mixer, editors, transport, playback through the WebAssembly core · [[Interface]] |
| Audio core | `native/formwav-dsp/`, `native/formwav-studio/` | Mixer and renderer, live effects, loudness, synths, native output and MIDI · [[Audio-Core]] |
| Engine service | `backend/app/` | Routes under `/api`, services, the window key, local-only guard · [[Engine-Service]] |
| Plug-in helpers | `native/formwav-host/`, `native/formwav-lv2/`, `backend/app/services/plugins.py` | Scanning, offline processing, live inserts and editors in separate processes · [[Plugin-Hosting]] |
| Desktop shell | `src-tauri/` | Starts the frozen engine, hands the window its key, menus and window chrome · [[Desktop-Shell]] |
| Extensions | `frontend/src/ui/extensions.ts`, `backend/app/routers/extensions.py` | Form Extension Contract API 1 · [[Extensions]] |
| Devices and sharing | `backend/app/routers/remote.py`, `room.py`, `share.py` | Paired devices, the recording room, shared editing · [[Devices-and-Sharing]] |
| Agents | `backend/formwav_mcp/`, `backend/app/routers/claude.py`, `frontend/src/ui/agent-pane.ts`, `frontend/src/dock/` | MCP, the in-app agent, the terminal dock · [[Agents-and-MCP]] |
| Android | `android/`, `backend/formwav_android.py`, `setup/build_android` | The APK · [[Android]] |

## Ports

| Port | What |
|---|---|
| 3060 | The Vite dev server for the window (development only; `host: false`, loopback) |
| 8060 | The engine (`FORMWAV_PORT`), and its HTTP MCP at `/mcp` |
| 8061 | `backend/formwav_mcp/serve --http`, the standalone MCP server over Streamable HTTP |
| 8978 | The paired-devices listener, only when turned on in Settings > Devices |

In the desktop app the engine serves the built window from its own origin (`FORMWAV_DIST`, mounted last in `backend/app/main.py`), so the page and the API share one origin.

## How an action flows

1. The person clicks a tool, a menu item or a key. Every menu bar item and session tool is a command in `frontend/src/ui/commands.ts`.
2. The command dispatches one or more session commands to `Engine.dispatch` (`frontend/src/engine/index.ts`), which runs `applyCommand` from `document.ts`, pushes the previous document onto the history and notifies subscribers of `document` and `history`.
3. Panels subscribed to the engine patch their mounted DOM in place. The player (`frontend/src/audio/player.ts`) turns the new document into a plan for the WebAssembly core and keeps playing.
4. Work the window cannot do goes to the engine: an offline effect posts to `/api/...` routes in `backend/app/routers/`, the engine writes new media, and the window adds it to the session with another command. Export posts the session to `/api/render`, where `backend/app/services/render.py` plans the same mix for the core built as a Python module.
5. Saving writes a `.fmw` file (format `formwav-session`, `backend/app/services/projects.py`) with a revision check.

An agent's call takes the same path from step 2: the MCP server or `/mcp` on the engine relays it through `/api/bridge/*` to the open window, which runs it as a command (`backend/app/routers/claude.py`).

## Contract for new capabilities

- Session state belongs to the reducer. A new edit is a new command type in `document.ts` that some interface code dispatches; a command type no code dispatches is dead.
- Preview and export must go through the same core. A new live effect kind touches the core's stages, the document's kinds, the player's maps, the lanes' filters, the export table in `backend/app/services/render.py`, the inspector and the editor tabs.
- The engine binds 127.0.0.1. Only the paired-devices listener opens a port on the network, and it admits pairing and the recording room only.
- A new agent tool is added once, in `frontend/src/ui/agent-pane.ts`, and reaches both the in-app agent and MCP. Then run `./formwav agents sync`.

## Related

[[Session-Engine]] · [[Engine-Service]] · [[Audio-Core]] · [[Agents-and-MCP]]
