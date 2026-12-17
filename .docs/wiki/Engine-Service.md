# Engine Service

The engine is a FastAPI application in `backend/app/`, started by `backend/boot_backend` with uvicorn on 127.0.0.1:8060 (`FORMWAV_PORT`). It stores media and sessions, runs the offline effects, repair tools and local models, renders exports through the core, opens native audio and MIDI, hosts plug-ins through helpers, and serves MCP. It holds no editable copy of the session: the window does. Routes are thin; the work is in `backend/app/services/`.

## Layout

| Path | What lives there |
|---|---|
| `backend/app/main.py` | The app: middleware (CORS, `WindowKeyGuard`, `LocalOnly`), every router, the optional voice runtime, the built window mounted last when `FORMWAV_DIST` is set |
| `backend/app/core/security.py` | `LocalOnly`: loopback client, loopback Host header, `x-formwav-local: 1` on every mutating `/api` request, `nosniff` |
| `backend/app/core/window_key.py` | The window key: claimed once by the window (`/api/window/key`), required for changes and for secret reads; agents identified by `x-formwav-agent` go through consent |
| `backend/app/core/seal.py`, `trust.py` | The sealed outside-agent setting (key in the system password store); certifi for urllib when Python has no CA store |
| `backend/app/core/paths.py`, `store.py`, `startup.py`, `version.py` | Data folder (`FORMWAV_DATA_DIR`, else a `data` folder made inside `backend/`), small JSON stores, one engine per data folder, `VERSION` |
| `backend/app/routers/` | `health`, `media`, `presets`, `device_groups`, `projects`, `render`, `terminal`, `native_audio`, `midi`, `agent`, `providers`, `models`, `cloud`, `remote`, `room`, `share`, `claude`, `agents`, `extensions`, `formbridge` |
| `backend/app/services/effects.py`, `core_effects.py`, `tools.py` | Offline effects and repair (heal, de-hum, de-click, noise reduction), the stored-WAV reader |
| `backend/app/services/render.py`, `export.py`, `bounce.py`, `surround.py` | Mix planning and rendering through the core, export formats, bounces, surround |
| `backend/app/services/projects.py` | `.fmw` sessions (`formwav-session`, format version 1), atomic writes, revision conflicts |
| `backend/app/services/media.py`, `aup_project.py`, `omf.py`, `aaf.py`, `otio.py`, `midi.py` | Import of media and of other project formats, Standard MIDI Files |
| `backend/app/services/transcript.py`, `vad.py`, `deepfilter.py`, `separate.py`, `local_speech.py`, `local_dub.py`, `tiger_dnr.py`, `singing.py`, `acestep.py` | Local models: transcription, speech detection, enhancement, separation, speech, dubbing, singing, music |
| `backend/app/services/providers.py`, `secrets.py`, `model_sizes.py`, `models_disk.py` | Cloud providers, keys in the system password store, model sizes and removal |
| `backend/app/providers.py` | The in-app agent's provider (Anthropic by default, OpenAI-compatible and others) |
| `backend/app/voice/` | The generative voice runtime, optional; `/api/voice/*` answers 503 with the install line when its packages are missing |
| `backend/app/ffmpeg_fetch.py`, `ffmpeg_record.py` | The pinned FFmpeg download for the desktop app, checked by SHA-256 |
| `backend/requirements*.txt` | The base engine, macOS, desktop freeze, Android and each optional model group |

## How it works

Every request passes `LocalOnly`, then `WindowKeyGuard`. Reads that are not secret pass. Anything else needs the window key in `x-formwav-window-key`, or a one-time ticket for the event stream, or comes from an agent (`x-formwav-agent`) and is allowed only after the person's answer in the window (see [[Agents-and-MCP]]). Paths under `/api/agents`, `/api/bridge`, `/api/terminal`, `/api/claude`, `/api/remote`, `/api/keys`, `/api/settings`, `/api/window` and `/api/extensions` are the window's only. A request that arrived through the paired-devices listener reaches `remote.DEVICE_PATHS` and nothing else.

Long work (a model download, a separation, a render) runs in the engine and reports progress through its routes; the window adds the resulting media to the session with a command. Models and their runtimes install into the data folder on request (Preferences, Models on this computer); the downloads `backend/HASHOUT_LOG.md` records (RNNoise, Silero VAD, Kokoro, the translation models, the Nyquist plug-ins, FFmpeg) are pinned to a revision and checked by SHA-256.

## The contract

1. Routes stay thin and call services. Session state is never kept here; the window sends the document when the engine needs it.
2. Every mutating route is reached through the window key or consent. Never add a route to `OPEN`, and never widen `remote.DEVICE_PATHS` or `remote.GUEST_PATHS`.
3. Every model, binary or data file the engine can fetch gets a line in `NOTICE` and `LICENSES.md` before it is used, and is pinned by hash. Gated or non-commercial weights are never bundled.
4. A new package in what ships must be covered by `THIRD-PARTY-NOTICES.txt`; `python scripts/notices.py --check` fails otherwise.
5. A new optional runtime degrades to a clear refusal (409, 503) naming what to install, as the voice runtime does.

## Gotchas

- `HEAL_SOURCE` in `backend/app/services/effects.py` stays `"surround"`; the heal runs only from an explicit Heal, never on a brush stroke end.
- `/api/generate` takes `freq`, not `hz`.
- The desktop freeze collects `app` with PyInstaller; data files (model lists, `cmudict`, `singers`, `headless.mjs`) are added by name in all three build scripts, or the desktop engine answers 500 where the checkout works.
- Tests run with `PYTHON_KEYRING_BACKEND` set to a failing backend (`backend/tests/conftest.py`), so they never touch the machine's password store.

## Related

[[Architecture]] · [[Audio-Core]] · [[Plugin-Hosting]] · [[Agents-and-MCP]] · [[Devices-and-Sharing]]
