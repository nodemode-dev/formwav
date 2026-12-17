# Desktop Shell

The desktop app is a Tauri 2 shell (`src-tauri/`) around the engine frozen with PyInstaller (`backend/desktop_entry.py`, shipped as the sidecar `formwav-engine`) and the plug-in helpers. The shell starts the engine, waits for its address and its window key, opens the window on the page the engine serves from 127.0.0.1, and stops the engine on exit. The page is a remote origin to Tauri and may call only a short, named list of shell commands.

## Layout

| Path | What lives there |
|---|---|
| `src-tauri/tauri.conf.json` | Product `FormWav`, identifier `ai.nodemode.formwav`, version site, bundle targets, `externalBin` (`formwav-engine`, `fwhost`, `fwnyq`, `fwvamp`, `fwlv2`), licence resources |
| `src-tauri/tauri.windows.conf.json`, `src-tauri/windows/` | Windows overrides and the NSIS hooks that stop a running engine before files are replaced |
| `src-tauri/src/main.rs` | Start: the sidecar with `FORMWAV_PORT=0` and `FORMWAV_WINDOW_KEY_STDOUT=1`, the key handed to pages of the engine's origin only, single instance, session files, the splash |
| `src-tauri/src/engine_start.rs`, `win_job.rs` | Waits (90 s for the address, 10 s for the key), the engine log tail on failure, a Windows job object so the engine ends with the app |
| `src-tauri/src/menu.rs`, `traffic_lights.rs`, `text_edit.rs`, `reveal.rs` | The macOS menu bar from the page's `set_menu`, the window title, edit actions for text fields, `app_ready` |
| `src-tauri/src/close_guard.rs` | Holds the main window's close until the page has asked about unsaved changes |
| `src-tauri/src/ui_scale.rs`, `desktop_entry.rs`, `system_wayland.rs` | Interface size as page zoom, the Linux AppImage's menu entry, system Wayland libraries |
| `src-tauri/capabilities/default.json` | The page's permissions: the commands above, the caption-button window calls and event listening, for `http://127.0.0.1:*` |
| `src-tauri/build.rs`, `gather_macos_libs`, `entitlements.plist`, `Info.plist` | Build checks, the macOS helpers' libraries, signing entitlements |
| `backend/desktop_entry.py`, `backend/formwav-engine-linux.spec` | The frozen engine's entry (`--selfcheck`), and the Linux PyInstaller spec |
| `build_macos_app`, `build_linux_app`, `build_windows_app.ps1`, `build_app` | The desktop builds |

## How it works

On launch the shell runs the `formwav-engine` sidecar with port 0. The engine binds a free port on 127.0.0.1, prints its address and, because `FORMWAV_WINDOW_KEY_STDOUT=1`, prints `formwav-window-key: <key>` once. The shell reads both, then opens the main window at the engine's address with an init script that sets `window.__FORMWAV_WINDOW_KEY` only when the page's origin is that address. The engine serves the built window from `FORMWAV_DIST`, so page and API share one origin. A second launch (single-instance plugin) hands its session file to the running window. The engine keeps its data in the per-user data folder `ai.nodemode.formwav` (`FORMWAV_DATA_DIR`), never beside the frozen code, and leaves when its app is gone.

## The contract

1. The page may call only `app_ready`, `set_window_title`, `text_edit`, `set_menu`, `desktop_entry_status`, `desktop_entry_set`, `ui_scale_get`, `ui_scale_set` and `close_guard`, the caption-button window calls and event listening. Never add to that list, and never grant `core:menu`.
2. A change to the engine's PyInstaller options goes into all three build scripts and `backend/formwav-engine-linux.spec`.
3. The Linux freeze leaves out `libstdc++` and `libgcc_s` so plug-ins built against a newer libstdc++ load; `build_linux_app` stops if the frozen engine still lists either.
4. The shell's version in `Cargo.toml`, `Cargo.lock` and `tauri.conf.json` moves with every release.

## Gotchas

- `src-tauri/build.rs` needs the sidecars in src-tauri/binaries (written by the build scripts, not in git) for the host triple even for `cargo check`; the CI `desktop shell` job writes stand-ins.
- On macOS 26 and later the dock icon follows the light or dark theme (`src-tauri/icons/FormWav.icon`).
- macOS needs the helpers' Homebrew (or, on Intel, MacPorts) libraries inside the bundle; `gather_macos_libs` copies them.

## Related

[[Architecture]] · [[Releasing]] · [[Troubleshooting]] · [[Plugin-Hosting]]
