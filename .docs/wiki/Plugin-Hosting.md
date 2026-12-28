# Plug-in Hosting

FormWav hosts third-party plug-ins (CLAP, VST3, LV2, LADSPA, Audio Unit on macOS, and ARA analysis) without loading them into the window or, in most cases, into the engine. Each job runs in a helper program, so a plug-in that crashes ends that job and never the engine. The engine's `backend/app/services/plugins.py` scans, lists and drives the helpers; the helpers are built from `native/`. The same folder holds the Nyquist and Vamp helpers and formwav's own repair tools packaged as CLAP plug-ins for other hosts.

## Layout

| Path | What lives there |
|---|---|
| `native/formwav-host/` | `fwhost`, the Rust helper for CLAP, VST3, LADSPA, AU and ARA: `scan`, `process`, `params`, `edit`, `instrument`, `live` |
| `native/formwav-host/src/offline.rs`, `params.rs`, `instrument.rs` | Scanning (vendor, `<module>#<n>` classes), offline rendering, parameters, instruments |
| `native/formwav-host/src/live.rs`, `live_editor.rs`, `editors.rs`, `window.rs` | Live inserts and the plug-in's own editor on the instance that plays |
| `native/formwav-host/src/vst3_msg.rs`, `ladspa.rs`, `au.rs`, `mac.rs`, `ara.rs`, `ara_sys.rs` | VST3 messages between controller and processor, LADSPA, Audio Unit, ARA |
| `native/formwav-lv2/fwlv2.c`, `build_fwlv2` | `fwlv2`, the LV2 helper on lilv: scan, process, live, X11 and external editors, CV ports, fixed blocks |
| `native/formwav-nyquist/` | `fwnyq`, Nyquist 3.15 for Nyquist scripts and plug-ins (`build_fwnyq`) |
| `native/formwav-vamp/` | `fwvamp`, the Vamp analysis host (`build_fwvamp`) |
| `native/formwav-clap/` | formwav's realtime De-noise and De-hum as CLAP plug-ins for any CLAP host |
| `native/formwav-dsp/src/plugin.rs`, `helper.rs` | The core's side: an in-process CLAP insert, or a pipe to a helper per insert in native output and exports |
| `backend/app/services/plugins.py` | `scan`, `catalogue_group`, `apply` (offline), `params`, `edit`, `live_insert`, `play_instrument`, folders, the executable-stack setting |
| `backend/app/services/nyquist.py`, `backend/app/services/vamp.py` | The Nyquist and Vamp helpers; Nyquist plug-ins install on request, pinned by SHA-256 |
| `backend/app/routers/media.py`, `native_audio.py`, `midi.py` | The plug-in routes (`/api/plugins`, `/api/plugins/edit`, `/api/plugins/execstack`), native output, instruments |

## How it works

`scan()` runs the helpers over the system's plug-in folders, `FORMWAV_PLUGIN_PATH` and the folders added in Settings, one scan at a time (`_scan_lock`). Each plug-in found appears in the effect catalogue's Plugins group as `plugin:<format>:<path>`, so the inspector, the repair area, the in-app agent and MCP reach it like any effect. A path is never taken from a request: only a plug-in the scan found can be loaded, because loading a library runs its code. `fwhost scan` prints each file's plug-ins as it is done, and what it read is kept in `plugin-scan.json` in the data folder by the file's size and date, so later starts read only new and changed files. A file that did not answer is not tried again until Scan again is pressed or the file changes. A scan that stops lists what it found and an entry saying where it stopped.

Applying a plug-in offline renders the media through `fwhost process` (or `fwlv2`) into new media, keeping the source. A plug-in as a track insert plays live only in the native build of the core: native output and exports. The core either hosts a scanned CLAP insert in its own process or keeps one helper process per insert, talking to it over a block pipe with a 20 ms deadline; a helper that stalls is passed dry and marked stopped after 5 s while the rest of the mix plays on. Since v2.48.0 the plug-in's own editor opens on that playing instance (`_edit_live`, through `NativeOutput.helper_control`), so its meters show the track and changes are heard at once; `rekey` renames the helper after an edit so the next mix keeps it. An editor that cannot open on the playing instance falls back to a separate one.

On Linux, a plug-in that needs an executable stack (refused by glibc 2.41 and later) loads in a helper started with `GLIBC_TUNABLES=glibc.rtld.execstack=2`; the setting `pluginExecStackHelper` turns this off.

## The contract

1. Plug-in code runs in a helper or, for a scanned CLAP insert, in the native core; never in the window and never from a path supplied by a caller.
2. A change to the helper protocol changes `fwhost`, `fwlv2` and the engine together. A helper from v2.47.0 or before exits on the first control message, so the helpers must be rebuilt with the engine.
3. Anything a helper prints for the engine is JSON on standard output; the engine takes the last line starting with `{`, because some editors print their own lines.
4. A failure names the plug-in and the reason, which the plug-in lists show on hover.
5. Desktop plug-in formats do not exist on Android; the lists say so there.

## Gotchas

- While a plug-in's window opens during playback, or shows its own dialog, that plug-in is skipped for the moment.
- An LV2 editor's change sent as a message while the transport is stopped may not be kept: `fwlv2` does not yet flush the UI's pending atom messages before reading state (open, in `native/HASHOUT_LOG.md`).
- The live editor work for v2.48.0 was checked on Linux only; macOS and Windows were built for but not run.
- `src-tauri/build.rs` needs the helpers in src-tauri/binaries (written by the build scripts) for the host triple, even for `cargo check`.

## Related

[[Audio-Core]] · [[Engine-Service]] · [[Desktop-Shell]] · [[Troubleshooting]]
