# FormWav Wiki

FormWav is the multitrack audio studio of the Form family: it records, edits, repairs, mixes and exports audio on the person's own machine, with no account and no upload. A vanilla TypeScript and Vite window holds the open session and applies every edit through one pure command reducer. A Python and FastAPI engine on 127.0.0.1 stores media and sessions, runs the offline effects, local models and exports, and serves the MCP server. One Rust audio core (`native/formwav-dsp`) mixes in both places: as WebAssembly in the window and as a Python module in the engine, so what plays is what exports. Plug-ins (CLAP, VST3, LV2, LADSPA, Audio Unit) run in separate helper programs built from `native/`.

**Current version:** v2.48.1 · **Stack:** TypeScript and Vite, Python 3.12 and FastAPI, Rust (cpal, pyo3, wasm32), Tauri 2 · **Platforms:** macOS, Windows, Linux, Android (experimental), web (from source)

## Status at a glance

| Area | State |
|---|---|
| Multitrack editing, mixer, offline effects, export | Stable, released for macOS, Windows and Linux |
| Audio core in the window and the engine | Stable · see [[Audio-Core]] |
| Plug-in hosting on Linux (CLAP, VST3, LV2) | Working, checked with real plug-ins under Xvfb for v2.48.0 · see [[Plugin-Hosting]] |
| Plug-in editors on the playing instance on macOS and Windows | **In testing**: built for both, not yet tried at run time (BUILD_NOTES, v2.48.0) |
| MCP server and agent dock | Stable · see [[Agents-and-MCP]] |
| Extensions (Form Extension Contract, API 1) | Working · see [[Extensions]] |
| Paired devices, recording room, shared editing | Working, off by default · see [[Devices-and-Sharing]] |
| Android APK (Android 14 or later, arm64) | **In testing**: an experimental formcompiler extra; the APK is not run in this repository · see [[Android]] |
| Interface tests in Firefox | **Not blocking**: the CI job is marked continue-on-error until its first green run |

## Where to go

- Using FormWav: the [[User-Manual]] · [[Manual-Sessions-and-Files]] · [[Manual-Editing]] · [[Manual-Mixing-and-Effects]] · [[Manual-Repair]] · [[Manual-Recording-and-Notes]] · [[Manual-Agents-and-AI]] · [[Manual-Settings]] · [[Manual-Shortcuts]] · [[Manual-Android]]
- New machine or new contributor: [[Getting-Started]]
- How the whole system fits together: [[Architecture]]
- Subsystems: [[Session-Engine]] · [[Audio-Core]] · [[Engine-Service]] · [[Plugin-Hosting]] · [[Interface]] · [[Desktop-Shell]] · [[Extensions]] · [[Devices-and-Sharing]]
- Agents, MCP and the dock: [[Agents-and-MCP]]
- The Android app: [[Android]]
- Conventions, CI and branches: [[Development-Workflow]]
- Building a release: [[Releasing]]
- Something broke: [[Troubleshooting]]

## Editing this wiki

The source of truth is the `.docs/wiki/` folder in this repository. Edit the pages there on a `docs/*` branch and merge them through a pull request. The `wiki` workflow (`.github/workflows/wiki.yml`) publishes `.docs/wiki/` to the GitHub wiki on every push to `main` that touches it, so direct edits in the GitHub wiki UI are overwritten at the next publish. The GitHub wiki must have one page created by hand once before the first publish, because the workflow can only clone a wiki that exists.

Changing a subsystem's contract means updating its page in the same pull request.

Formatting rule for every page: no emoji, no em dash (use the interpunct `·`, a comma, a colon or parentheses), versions written with dots as `v1.2.3`, times in US Eastern.
