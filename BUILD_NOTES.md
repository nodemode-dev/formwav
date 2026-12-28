# Build notes

How each build of formwav is made and what to watch. Times are US Eastern.

## Desktop (macOS, Windows, Linux)

formcompiler runs `./build_macos_app`, `build_windows_app.ps1` and `BUNDLES=deb,rpm,appimage TARBALL=1 ./build_linux_app` (`formcompiler/apps/formwav.json`). Each builds the window, freezes the engine with PyInstaller, builds the helpers (fwhost, fwnyq, fwvamp, fwlv2) and bundles the Tauri shell.

- Linux freezes the engine from `backend/formwav-engine-linux.spec`, which carries the same options as the macOS and Windows command lines and leaves out `libstdc++` and `libgcc_s`, so the system's copies are used and plug-ins built against a newer libstdc++ load. `build_linux_app` stops when the frozen engine still lists either. A change to the engine's PyInstaller options goes into all three scripts and this spec.
- The shell's `build.rs` needs the sidecars in `src-tauri/binaries` for the host triple, even for `cargo check`.

## Android

`setup/build_android <version>` builds `release-dist/formwav-<version>-android-arm64.apk` (contract C5): the window with its WebAssembly core, pydantic-core and formwav-dsp wheels for `aarch64-linux-android` (`setup/android_wheels.py`), the engine staged for Chaquopy, FFmpeg from formai-binaries placed in `jniLibs` after its SHA-256 check, the notices (`setup/notices_android.py`) and the Gradle build. Signing: `FORMAI_ANDROID_*`, else the debug key.

- FFmpeg comes from formai-binaries' 7.1.5-3, the first release with an `aarch64-linux-android` build; `backend/app/ffmpeg_record.py` pins its two programs and seven libraries (2.48.1). The build still stops without it unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1`.
- `android/app/src/main/java/ai/nodemode/formwav/Termux.kt` is the suite's shared file; copy a new version over it with only the package line changed.
- numpy is Chaquopy's 1.26.2 for Python 3.13 (the desktop has 2.5.2).

## Checks run for 2.50.0 (2026-12-26)

- Line up by sound in the built window against the source engine, on made-up recordings of 700 s with one passage played three times: a recorder 30 ppm fast moved 190.500 s to its place and was corrected; a 44.1 kHz file placed just before the command moved 297.250 s, where it was skipped before; a 14 s clip already in line, whose sound also plays 120 s later, stayed in both runs with "check by ear" (it was moved before); an unrelated clip stayed. The results list read in all 25 languages, nothing left in English.
- The whole of `backend/tests`, the interface tests in Chromium included: 746 passed, 23 skipped (the ADM judge, Kokoro and the dubbing model, Silero VAD and TIGER are not on this machine). Window smoke: 2 passed. `cargo test --locked` in `native/formwav-dsp`: 77 passed. The audio core was built from this tree, for Python and as WebAssembly.
- `tsc`, `vite build`, `npm audit --audit-level=low` (0 vulnerabilities), the CI's ruff selection, `scripts/agents.py sync --check`, `scripts/notices.py --check` and the four Cargo locks are clean.
- Not run: the shell, a frozen engine, Windows, macOS, Android, Firefox, real recordings, the download of formsync from its published release (a local archive with the pinned SHA-256 was used).

## Checks run for 2.49.2 (2026-12-25)

The window's core, the engine's core and `fwhost` change together in this version: a build needs all three made from this source.

- On Linux, with the core built from this source: `backend/tests` with the interface tests in Chromium and the MCP server's and the ADM renderer's environments 751 passed, 18 skipped (models that are not installed here); the window smoke; the tests of the core, the plug-in host and the shell; `npm run build`; `cargo check --locked` for the shell, and for the plug-in host's Windows target; ruff, `scripts/notices.py --check`, `formwav agents sync --check`, `npm audit`.
- Takes in Chromium with its stand-in microphone and a stand-in interface in the engine: two tracks, a punch at 48 and 96 kHz, a loop with 50 ms of latency, a store refused once and for good, the engine away, an input ended, a missing one, two interfaces, a reload during an engine take, a second window, and the playback speed at a half, at two and under a time track (each take on the playhead to the sample). Engine takes of 3 s landed within 4 ms, ten in a row; takes of 0.7 s on the loaded machine up to 33 ms out.
- 40 minute stereo files in the browser's output: a loop over its wrap, a cut back to the start, a pitched clip, one file on two tracks and jumps, almost 9,000 reports without a silent one, 178 MB in the core.
- The engine: a two hour stereo MP3 imported, read near its end and normalized, and a two hour take of 2.8 GB stored in 8 s; a 24-bit export of 10 minutes with 166 MB beside a 219 MB mix; AAF files with two rates, a dissolve and a gain; the long form of 5.1 and ADM files, forced on small ones; cue points under a time track; a plug-in helper that ends in a render, one that prints a megabyte, and a scan with a plug-in file that hangs; a made mono LV2 effect on a stereo track.
- The session window against a stand-in shell: a second file asks, Close pressed again is held, an edit during a save is kept for recovery, unsaved work survives Cancel, other work and a save, and Save writes the opened file, which asks when it has changed.
- With the CPU slowed five times: a refused Record, a held take's question, the take placed and a warped clip split, with no lane or clip rebuilt and no frame without lanes.
- Not run: the shell itself (compiled, not started), Windows, macOS, Android, an audio interface, a real VST3 or LV2 editor, Google Drive itself, a file over 4 GB, and Firefox.

## Checks run for 2.49.1 (2026-12-23)

- Right-clicks with a real mouse in Chrome on Linux, the built window with the source engine: 1,093 points over Home, the title bar, the lanes, every tab of the side columns and the editor, the four layouts, the menus, the palette, every section of Preferences and every dialog, then the splash, the latency probe in its frame and a terminal. The browser's menu opens only in text fields and the terminal; the track menu, Move to a folder and a launch cell's list still open. On 2.49.0 the probe and the splash showed the browser's menu and the terminal showed nothing.
- An extension's panel (form.ext's Marker List template, in its `sandbox="allow-scripts"` frame) with the script of `src-tauri/src/browser_menu.rs` added to every frame: hidden on the panel and its button, kept in its text field. Without the script the menu opens on all three.
- Takes with Chrome's stand-in microphone, F5, Ctrl+R, Ctrl+Shift+R and Alt+Left pressed through xdotool: the page and the take stay, and closing the page asks. With nothing recording the keys reload and go back as before. The guard holds while the take is being saved and while a MIDI take (a stand-in keyboard) is still being rendered, and lets go once it is placed. On 2.49.0 F5 and Ctrl+R reloaded the page in the middle of a take, unasked.
- The shell's close request, stood in for in the page: the question comes in the middle of a take with Cancel focused, in all 25 languages with nothing cut off, and the session's own question follows when it has changes. On 2.49.0 an empty session was let go in the middle of its first take.
- `npm run build` (tsc and vite), `cargo check --locked` for the shell, the version-site tests, `scripts/agents.py sync --check` and `scripts/notices.py --check` are clean.
- Not run: the shell itself (compiled, not started), Windows, macOS, Android, and every test that needs the audio core, which this machine does not have: the interface tests, and the window smoke test's main page, whose one failed request is `/api/surround/layouts`.

## Checks run for 2.49.0 (2026-12-21)

- The MCP server, from source on Linux (`desktop_entry.py`, not a frozen engine): `run mcp`, `mcp`, `--mcp` and `--mcp-stdio` each answer `initialize` and list 37 tools (formcompiler's `mcp_smoke.py`); `run mcp --check` prints the name, version and tools and exits 0.
- backend tests: agent manifest, trust, no-window, start, stdio wait and agents 40 passed, 1 skipped; model keys, cloud, notices 49 passed, 2 failed (this machine has no built audio core).
- The built window in Chrome: menus by keyboard, the select list, Preferences moved and narrow, the dock's tour once across two profiles. `tsc`, `npm run build`, `actionlint`, `scripts/agents.py sync --check` and `scripts/notices.py --check` are clean.
- The Windows start, on Linux with a shim that gives each descriptor the lock the Windows C runtime takes (backend/HASHOUT_LOG.md#own-stdin): ready in under a second, with the Linux read and with the Windows loop, three times each; closing the pipe, or killing the window's process, ends the engine.
- Not run: the end-to-end window tests and every check that needs the audio core, a frozen build, Windows, macOS, Android.

## Checks run for 2.48.6 (2026-12-21)

- The Windows start (backend/HASHOUT_LOG.md#stdin-deadlock): the pipe watch with each answer Windows gives; from source on Linux, a start answers /api/health with 200 and closing stdin ends the engine with code 0 and no lock left; the shell passes `cargo check --target x86_64-pc-windows-gnu`.
- The shipped 2.48.4 OpenBLAS DLL, read: it holds the Fortran runtime, reads GFORTRAN_STDIN_UNIT, and calls `_fstat64`, `_isatty` and `_lseeki64` in the C runtime Python uses.
- backend tests (not e2e): the same results on main and on this branch, 300 passed; the failures and errors on both come from this machine having no built audio core and no models.
- Not run: the engine or a build on Windows, the tester's PC, the window tests, macOS.

## Checks run for 2.48.5 (2026-12-20)

- The Windows start (backend/HASHOUT_LOG.md#no-wmi), from source on Linux: a normal start of `desktop_entry.py` as the shell starts it answers /api/health with 200 and logs no warning after 33 seconds. With `platform.machine` made to never return (a WMI query with no answer), the 2.48.4 engine logs only "engine started" and prints nothing, the tester's dialog exactly; 2.48.5 logs "still starting after 30 seconds, at ... machine.py:19 machine <- ffmpeg_fetch.py:27 host_triple" at 30 seconds. With `sys.platform` set to win32 and `platform.machine`, `system` and `uname` held, `machine()` and `host_triple()` return at once.
- The shipped 2.48.4 Windows portable zip, read: its engine is Python 3.12.10 with `_wmi.pyd`, whose `platform.machine()` asks WMI with no time limit on the query (CPython 3.12.10 PC/_wmimodule.cpp).
- backend tests (not e2e): the same results on main and on this branch, 300 passed; the failures and errors on both come from this machine having no built audio core and no models.
- Not run: a Windows build, the tester's PC, the window tests, macOS.

## Checks run for 2.48.4 (2026-12-18)

- Issue #69 against a real engine (the 2.48.3 engine, formwav-dsp built here with ALSA headers) and the built window in headless Chromium 161: File > Open the demo session with POST /api/projects/demo held by page.route, a 1 s mono 48 kHz WAV imported through `.fw-file`, then the request released. Before the fix: 1 lane and Undo enabled, then the demo's 6 lanes, Undo disabled, Ctrl+Z nothing. After: the question once; Cancel keeps 1 lane with Undo enabled and Ctrl+Z takes the import back; OK opens the demo. Nothing imported: the demo opens with no question. The same at 4x CPU throttling and 150 ms latency. The notice read in German from the new table.
- `tsc --noEmit` and `vite build` clean. backend tests (not e2e) 663 passed, 66 skipped; `tests/e2e/test_interface.py` 40 passed, with the WebAssembly core built into `frontend/public/core` as `frontend/oc_install` does (without it every interface test fails on its 404).
- Not run: the desktop and Android builds, Firefox and WebKit, Windows and macOS.

## Checks run for 2.48.3 (2026-12-17)

- Issue #67 in headless Chrome against the built Mix demo from `file://`, a 1 s mono 16-bit WAV opened while the status said "Loading the session media", 10 reloads each: before the fix 0 of 10 kept it, after 10 of 10 (listed sixth). The Produce demo the same way: 0 of 10 before, 10 of 10 after.
- With the media packs held back over a loopback server: in the Mix demo, two files opened early (both kept, in order), a drop (kept), removing one of two (the other kept), undo during the load (one kept), and undo and redo after the session lands. In the Produce demo, 3 of 3 kept, and undo and redo after it lands. In the Repair demo, before the fix 3 of 3 runs ended on the 1917 recording, after 3 of 3 stayed on the opened file.
- With the CPU throttled 4x, the early track's row is the same node before and after the session lands. No rows were removed, and no layout shift was recorded.
- The three demos were rebuilt with `npx vite build --config ...` from `frontend/`. The stylesheets the builds wrote were put back. The demos' TypeScript, checked with tsc through a scratch config, shows only the three errors it shows on 2.48.2, all in files this release does not touch.
- Also run: `npm audit --audit-level=low` (0 vulnerabilities) and `npm run build` in `frontend/`; the two version-site tests in `backend/tests/test_engine.py`; compileall and the CI's ruff selection; `python3 scripts/notices.py --check`.
- Not run: the full `backend/tests` suite, the window tests and `cargo test` (no Rust or engine change); macOS and Windows; Firefox and Safari.

## Checks run for 2.48.2 (2026-12-17)

- `demo/src/wav.ts` bundled with esbuild into a scratch folder and run in Node: mono 24-bit 44,101 frames gives 132,348 bytes, RIFF size 132,340, data size 132,303, the last byte 0 (before the fix 132,347 and 132,339). Mono 24-bit 44,100 frames (132,344), stereo 24-bit 44,101 (264,650), mono 16-bit 44,101 (88,246) and mono 32-bit float 44,101 (176,448) are as before. ffprobe reads all five; Python's wave module reads the four integer files; a RIFF chunk walk ends at the end of each file.
- The three demos rebuilt with `npx vite build --config ...` from `frontend/`: each bundle changed only in encodeWav.
- `npm ci`, `npm audit --audit-level=low` (0 vulnerabilities), `npm run build` in `frontend/`; `cargo test --locked` in `native/formwav-dsp` (77 passed); compileall and the CI's ruff selection; `python3 scripts/notices.py --check`; the version-site test.
- Not run: the full `backend/tests` suite and the window tests (this machine has no ALSA headers to build the core for Python, so the core test reports it missing); macOS and Windows.

## Checks run for 2.48.1 (2026-12-16)

- `backend/app/ffmpeg_record.py` is the same file as FormVis's and FormCraft's at 7.1.5-3 (`diff`, no difference); it loads with all five platforms, nine files for Android.
- `python3 scripts/notices.py --check`: the notices cover everything that ships.
- Not run: `setup/build_android` and the APK; the release run is the test.

## Checks run for 2.48.0 (2026-12-16)

- DISTRHO's 3BandEQ under Xvfb, a 100 Hz sine through the live helpers: dragging Low in the plug-in's own window during playback took the output from 0.353 to 0.158 RMS within half a second (VST3 and CLAP builds) and to 0.082 (LV2 build). The window opened in 0.08 to 0.13 s.
- x42's EBU meter (LV2) on the live helper: both needles at +12 for a -6 dBFS sine, so the editor sees the signal that plays.
- Through the engine (`formwav_dsp.NativeOutput` on the null device, an in-engine CLAP insert moved into a helper): the drag took loudness from -8.1 to -15.0 LUFS, the state from 122 to 135 bytes; `rekey` moved the helper to the new key and the next mix kept it.
- `NativeOutput.editor_closed`: False while the editor was open, True after a close from the app, and the helper's `formwav-editor-closed` line arrived when the window manager closed the window, for fwhost (VST3) and fwlv2.
- A protocol driver at real-time pace against `fwhost live clap effect` and `fwlv2 live effect` (3BandEQ, MVerb): every control code answers as `native/HASHOUT_LOG.md` #live-helper says, open and close four times in a row works, and a block's round trip with the editor open is p95 0.10 to 0.30 ms, at most 2 to 6 ms (it was p95 5.0 ms, at most 9.8 ms, while each turn kept `pump`'s 5 ms pause).
- DPF's VST3 assertion `outparamsptr != nullptr`, printed in every block before: gone.
- A VST3 live session ends cleanly with its module left loaded (unloading it before the COM pointers were released ended the helper with signal 11).
- Through the running engine (uvicorn under Xvfb, `/api/plugins/edit` while the native output played a 100 Hz sine): 3BandEQ as a VST3, CLAP (moved into a helper) and LV2 insert, Nekobi as a note clip's instrument (VST3, CLAP, LV2) and on the keyboard (VST3): each answered `"live": true` with a new state, the level moved while the window was open (3BandEQ 0.500 to 0.224, LV2 0.500 to 0.116; Nekobi 0.118 to 0.060), and the next mix or note source with the new state kept the same helper process. The keyboard's helper was started again after its edit; the fix now in the tree was run in a copy (same process, level kept). Audio missing while a window opened, with the round trip still under the audio lock: 0 to 0.09 s.
- `pytest tests/test_plugin_stateless.py` in `backend`: 1 passed.
- `cargo check --release` for x86_64-pc-windows-gnu, x86_64-pc-windows-msvc, aarch64-apple-darwin and x86_64-apple-darwin: no errors in `native/formwav-host`, none in `native/formwav-dsp` with the python and native features. `cargo build --release --target x86_64-pc-windows-gnu` links fwhost.exe with mingw-w64. fwlv2.c compiles with `-Wall -Wextra` and no warnings for mingw and for its non-Linux branch.
- `cargo build` of fwhost on Linux: no warnings; fwlv2.c with `-Wall -Wextra`: no warnings.
- The checks above ran before the last round of changes (the helper's own lock and its 20 ms block deadline, `bus`, the keyboard's key, `held_entry`, the flushes, the display hold and the review fixes). On the final tree:
  - formwav-dsp: `cargo check --features native,python` clean, `cargo test --features native` all suites passed. fwhost: `cargo build --release` no warnings, `cargo test --release` passed, `cargo check --release` for x86_64-pc-windows-gnu and aarch64-apple-darwin clean (main.rs's older unused `take_gui_resize` aside). fwlv2.c with `-Wall -Wextra`: no warnings; `native/formwav-lv2/build_fwlv2` built it.
  - A stand-in helper that stalls 3 s as an insert on bus 1: playback went on, bus 2 kept its peak 0.488, bus 1 passed dry during the stall and was processed again right after; a status message sent during it waited 2.72 s without stopping the audio. A 30 s stall: marked stopped after 5 s, the audio went on.
  - Two inserts with one key on buses 3 and 5: each bus reaches its own helper, and a rekey on bus 5 renames only that one.
  - Through the running engine: the 3BandEQ inserts (VST3, CLAP, LV2) and Nekobi on note clips and on the keyboard as above, the keyboard's helper now kept after its edit (0.060); a second edit request while one is open answers 422; moving a value in a "clips" message while the window is open keeps the helper and the window; an editor error names the plug-in once.
  - No blocks at all, a drag, then the state: 3BandEQ's state held the edit 15 of 15 for VST3 and 15 of 15 for CLAP (122 to 135 bytes), where before it did not; closing without asking for the state first, 12 of 12 each.
  - The black window under Xvfb (an X server with no other client resets when DISTRHO's VST3 editor closes its own connection): live opens failed 5 of 15 before the display hold and 0 of 36 after, CLAP 10 of 10; `fwhost edit vst3 3BandEQ - 1 </dev/null` 3 of 15 failed before, 20 of 20 opened after.
  - x42's fil4 (LV2, OpenGL) opens on the live helper in 357 ms and opens again after a close.
  - `pytest tests/test_plugin_stateless.py`: 1 passed.
  - `npx tsc --noEmit` in `frontend`: exit 0. fwhost `cargo check --release` for x86_64-pc-windows-gnu, x86_64-pc-windows-msvc, x86_64-apple-darwin and aarch64-apple-darwin: no errors; `cargo build --release --target x86_64-pc-windows-gnu` links fwhost.exe. The formwav-dsp wheel rebuilt with maturin and the engine check run again on it: the CLAP insert moved into a helper, -8.05 to -15.0 LUFS after the drag, state 122 to 135 bytes, rekeyed, the same helper after the next mix.
  - The bus, through the running engine: two clips on buses 1 and 2, each with the same VST3 3BandEQ insert at the same state. An edit with bus 2 changed only bus 2 (0.500 and 0.224), with bus 1 only bus 1 (0.224 and 0.500), with no bus the first insert as before, and with a bus not in the mix a separate copy opened.
- A helper from 2.47.0 or before exits on the first control message (run here), so fwhost and fwlv2 must be rebuilt with the engine.
- Not run here: macOS and Windows at run time, a physical audio device, LSP and Surge XT (not installed), a Qt LV2 editor, the page itself in a browser.
- Open: fwlv2 does not flush an LV2 UI's pending atom messages before the state is read, so such a change made with the transport stopped may be lost; a helper from an older release is not told apart before the first control message. Both are in the native log (#live-editor, #live-editor-engine).

## Checks run for 2.47.0 (2026-12-16)

- `cargo build --release` in `native/formwav-host`: no warnings; `cargo test`: passed.
- Debian's `dpf-plugins-vst3` under Xvfb: `fwhost edit` on 3BandEQ, PingPongPan and MVerb printed DISTRHO's `res == V3_TRUE` and `message != nullptr` assertions before the IMessage change and neither after.
- `fwlv2 edit` on x42 and DISTRHO LV2 plug-ins: opened before and after, so the LV2 editor failures in issue #59 were not reproduced here.
- `fwhost params` on PingPongPan (VST3) and MVerb (CLAP): listed.
- `npx tsc --noEmit` in `frontend`: passed.
- Not run here: the Devices knobs in a running window, a changed knob heard on native output, macOS and Windows plug-in hosting.
- Open: issue #59 items 1 and 2 (an instrument's or effect's input and output while its editor is open, and an editor change heard during playback) need the editor to live in the playing instance; the design is in `native/HASHOUT_LOG.md`.

## Checks run for 2.46.0 (2026-12-15)

- `npm run build` in `frontend`: built.
- The engine from a venv of `backend/requirements.txt`: imported, started on 127.0.0.1, the new routes answered.
- MCP: `initialize` and `tools/list` over stdio answered (37 tools).
- `cargo check` for `native/formwav-host`, `native/formwav-dsp` (python and native features) and `src-tauri`: passed.
- `fwlv2` compiled with lilv 0.24.22 and run against installed LV2 plug-ins and a fixed-block test bundle.
- `./formwav agents sync --check`: current.
- Not run here: the APK (built by formcompiler), the PyInstaller freeze, the macOS and Windows builds, a glibc 2.41 system for the executable-stack helper.
