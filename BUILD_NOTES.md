# Build notes

How each build of formwav is made and what to watch. Times are US Eastern.

## Desktop (macOS, Windows, Linux)

formcompiler runs `./build_macos_app`, `build_windows_app.ps1` and `BUNDLES=deb,rpm,appimage TARBALL=1 ./build_linux_app` (`formcompiler/apps/formwav.json`). Each builds the window, freezes the engine with PyInstaller, builds the helpers (fwhost, fwnyq, fwvamp, fwlv2) and bundles the Tauri shell.

- Linux freezes the engine from `backend/formwav-engine-linux.spec`, which carries the same options as the macOS and Windows command lines and leaves out `libstdc++` and `libgcc_s`, so the system's copies are used and plug-ins built against a newer libstdc++ load. `build_linux_app` stops when the frozen engine still lists either. A change to the engine's PyInstaller options goes into all three scripts and this spec.
- The shell's `build.rs` needs the sidecars in `src-tauri/binaries` for the host triple, even for `cargo check`.

## Android

`setup/build_android <version>` builds `release-dist/formwav-<version>-android-arm64.apk` (contract C5): the window with its WebAssembly core, pydantic-core and formwav-dsp wheels for `aarch64-linux-android` (`setup/android_wheels.py`), the engine staged for Chaquopy, FFmpeg from formai-binaries placed in `jniLibs` after its SHA-256 check, the notices (`setup/notices_android.py`) and the Gradle build. Signing: `FORMAI_ANDROID_*`, else the debug key.

- formai-binaries has no `aarch64-linux-android` FFmpeg release yet and `backend/app/ffmpeg_record.py` has no record for it, so the build stops there unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1`. Add the release's file hashes to the record when it is published.
- `android/app/src/main/java/ai/nodemode/formwav/Termux.kt` is the suite's shared file; copy a new version over it with only the package line changed.
- numpy is Chaquopy's 1.26.2 for Python 3.13 (the desktop has 2.5.2).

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
