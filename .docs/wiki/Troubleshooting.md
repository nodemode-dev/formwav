# Troubleshooting

Real failure modes, taken from `CHANGELOG.md`, `BUILD_NOTES.md` and the HASHOUT logs, each with its fix. The version in parentheses is the release that fixed or explained it.

## Running from source

| Symptom | Cause and fix |
|---|---|
| The interface tests fail in numbers (27 at once) with a 404 for the core | The built core, frontend/public/core/formwav_dsp.wasm, is missing. Run `frontend/oc_install`, which adds the `wasm32-unknown-unknown` target and builds it (v2.45.0) |
| A change type-checks in the dev server but CI fails | The dev server does not type-check. Run `npm run build` in `frontend` |
| `npm audit` fails in the `interface` job | A dependency advisory; v2.48.1 moved to Vite 8.3.8 for GHSA-p4f5-76q4-ffq7. Update the pin in `frontend/package.json` |
| `/api/voice/...` answers 503 | The voice runtime is optional. Install `backend/requirements_voice.txt` (`requirements_voice_macos.txt` on a Mac), then `backend/requirements_voice_qwen.txt` with `--no-deps` |
| A call answers 403 "Only the formwav window can do this" | Changes need the window key. Use the window, or call as an agent with `x-formwav-agent` and answer the window's Allow prompt |
| Downloads fail certificate checks with python.org's Python on a Mac | `backend/app/core/trust.py` installs certifi's bundle for urllib when Python has no CA store; make sure `certifi` is installed in the venv |
| Tests behave differently on macOS or Windows around stored choices | The suite must not use the machine's password store; `backend/tests/conftest.py` sets `PYTHON_KEYRING_BACKEND` to a failing backend before anything asks for one |

## Audio and media

| Symptom | Cause and fix |
|---|---|
| Native output fails on Linux with "snd_pcm_open failed ... No such device or address" | Native output opened only ALSA through the bundled libasound. Since v2.45.4 the core opens the sound server's output |
| A 24-bit WAV is refused, or the browser's engine loads for ever on a long file | The stored-WAV reader read only 32-bit float and 16-bit. Since v2.45.4 it reads 24-bit, 32-bit integer and 64-bit float (`backend/app/services/tools.py`) |
| Transcribing a long clip from the Voice tab is refused as too large | Raise `FORMWAV_MAX_TRANSCRIBE_BYTES` (1 GB by default, v2.45.4) |
| No ffmpeg in the desktop app | It uses an `ffmpeg` on the PATH, or downloads the pinned LGPL build on first run (`backend/app/ffmpeg_fetch.py`); check the network on first run |

## Plug-ins

| Symptom | Cause and fix |
|---|---|
| A plug-in built against a newer libstdc++ (GLIBCXX 3.4.31 or later) fails to load on Linux | The frozen engine carried its own libstdc++. Since v2.46.0 the Linux freeze leaves out `libstdc++` and `libgcc_s` (`backend/formwav-engine-linux.spec`), and `build_linux_app` stops if they come back |
| A plug-in fails on glibc 2.41 or later with an executable-stack error | Turn the executable-stack helper back on in Preferences, Plugins and Extensions (on by default since v2.46.0); the plug-in list says why when it is off or fails |
| A plug-in's helper exits on the first control message | The helpers are older than the engine (v2.47.0 or before). Rebuild `native/formwav-host` with `cargo build --release` and `fwlv2` with `native/formwav-lv2/build_fwlv2` |
| A plug-in's track is silent for a moment while its window opens | Known: the plug-in is skipped while its window opens during playback or shows its own dialog (v2.48.0) |
| An LV2 editor's change made while stopped is lost after Done | Known: start playback for a moment first (v2.48.0) |
| A plug-in plays in exports but not in the window's preview | By design: plug-ins play only in the native core (native output and exports) |

## Builds

| Symptom | Cause and fix |
|---|---|
| `cargo check` in `src-tauri` fails on missing binaries | `src-tauri/build.rs` needs the sidecars in src-tauri/binaries for the host triple; build them, or write stand-ins as the CI `desktop shell` job does |
| The desktop engine answers 500 for local speech while the checkout works | PyInstaller's `--collect-all app` brought code but not data. Data files are added by name in all three build scripts (v2.45.0); add any new one there too |
| `setup/build_android` stops: "formai-binaries has no aarch64-linux-android release of ffmpeg yet" | `backend/app/ffmpeg_record.py` named a release without an Android build. v2.48.1 names 7.1.5-3. For a local build without FFmpeg set `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1` |
| The Windows engine freeze fails on its arguments | Keep the PyInstaller arguments passed one by one in `build_windows_app.ps1` (v2.31.1) |

## Related

[[Getting-Started]] · [[Plugin-Hosting]] · [[Desktop-Shell]] · [[Android]]
