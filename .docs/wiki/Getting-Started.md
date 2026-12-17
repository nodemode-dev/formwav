# Getting Started

There are two ways to use FormWav: install the desktop app, or run the web window and the engine from this repository. The desktop app is the same window and engine, frozen and wrapped in the Tauri shell.

## Download the desktop app

| Platform | Where |
|---|---|
| macOS, Windows, Linux | The download links in the README's Download table (`https://formai.tools/get/formwav/<platform>`), or the FormWav releases on formcompiler |
| Android 14 or later, 64-bit Arm | The `formwav-<version>-android-arm64.apk` asset of the release, when formcompiler's experimental Android extra produced one · see [[Android]] |

FormWav does not update itself. FormPortal keeps it up to date, or download the new version again. The desktop app uses an `ffmpeg` on the PATH when there is one, and otherwise downloads its own LGPL build on first run (`backend/app/ffmpeg_fetch.py`, pinned in `backend/app/ffmpeg_record.py`).

## Requirements for running from source

- Node 20.19 or newer (CI uses Node 22)
- Python 3.12
- Rust stable, with the `wasm32-unknown-unknown` target (the installer adds it)
- git and `ffmpeg` on the PATH
- Debian and Ubuntu: `libasound2-dev pkg-config`

## macOS and Linux

```sh
git clone git@github.com:nodemode-dev/formwav.git
cd formwav
./formwav_oc_install     # the engine venv, the audio core and the interface
./formwav                # engine on http://127.0.0.1:8060, window on http://localhost:3060
```

What `./formwav_oc_install` does:

1. `backend/oc_install` makes a venv in backend/venv, installs `backend/requirements.txt` (`backend/requirements_macos.txt` on a Mac), builds the audio core into the venv with `maturin develop`, builds the plug-in host `native/formwav-host`, and makes a separate venv for the MCP server in backend/formwav_mcp/venv.
2. `frontend/oc_install` runs `npm install`, then builds the core to WebAssembly and copies it to frontend/public/core/formwav_dsp.wasm.

`./formwav` then starts `backend/boot_backend` (uvicorn with reload on `backend/app/`) and `frontend/boot_frontend` (`npm run dev`). Optional keys go in Preferences, Keys and Models; a key in a backend/.env file or the environment is read first.

Other subcommands of `./formwav` (its `help` prints them all):

| Command | What it does |
|---|---|
| `./formwav doctor` | Says which tools are installed and whether the engine and interface are |
| `./formwav build` | `npm run build` in `frontend` (type check, then Vite) |
| `./formwav app [--open]` | Runs `build_app`: install, build the desktop app for this computer, and with `--open` install and launch it |
| `./formwav desktop build` | `build_macos_app` on a Mac, `build_linux_app` elsewhere |
| `./formwav claude` | Claude Code with formwav's HTTP MCP on the open session |
| `./formwav cli list` · `cli run <id> key=value` | The command registry on the open window |
| `./formwav cli headless run --in FILE.fmw --cmd JSON --bounce OUT.wav` | Engine commands on a saved session with no window |
| `./formwav agents sync [--check]` | Rewrites or checks `agents/manifest.json` |

## Windows

```bat
formwav_oc_install.bat
formwav.bat
```

`formwav.bat` opens two console windows, `backend/boot_backend.bat` and `frontend/boot_frontend.bat`.

## Build the desktop app locally

| System | Command | Output |
|---|---|---|
| macOS | `./build_macos_app` | A `.dmg` under src-tauri/target/release/bundle/ (as for every bundle below) |
| Linux | `./build_linux_app` (`BUNDLES=deb,rpm,appimage TARBALL=1` for every package) | `.deb`, and optionally `.rpm`, AppImage and `.tar.gz` |
| Windows | `powershell -ExecutionPolicy Bypass -File .\build_windows_app.ps1` | An NSIS installer |
| Any of the first two | `./build_app [--open] [--clean] [--no-install]` | Installs what is missing and calls the system's script; logs to `build_app.log` |

Each script builds the window, freezes the engine with PyInstaller, builds the helpers (`fwhost`, `fwnyq`, `fwvamp`, `fwlv2`) and bundles the shell. Linux needs `webkit2gtk-4.1`, `gtk+-3.0`, `sndfile`, `portaudio-2.0`, `lilv-0` and `alsa` through pkg-config; the script prints the apt line when one is missing. Windows builds the C helpers in MSYS2's UCRT64 shell. The released builds come from formcompiler, not from these local runs · see [[Releasing]].

## The offline demos

`demo/index.html` (Mix), `demos/repair/index.html` and `demos/produce/index.html` open in a browser with no engine and no network.

## Related

[[Architecture]] · [[Development-Workflow]] · [[Troubleshooting]]
