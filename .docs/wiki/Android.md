# Android

FormWav for Android is the same window and the same engine as the desktop app, packaged as an APK for Android 14 or later (API 34) on 64-bit Arm (`arm64-v8a`): tablets, Samsung DeX, Chromebooks and phones. Chaquopy runs the engine's Python inside the app's own process on 127.0.0.1, and an Android WebView shows the window. It is built by formcompiler's **experimental** `android` extra; the APK is not run in this repository's checks, so treat it as in testing.

## Layout

| Path | What lives there |
|---|---|
| `setup/build_android` | Builds `release-dist/formwav-<version>-android-arm64.apk`; the version defaults to the one in `src-tauri/tauri.conf.json` |
| `setup/android_wheels.py` | Builds the pydantic-core and formwav-dsp wheels for `aarch64-linux-android` |
| `setup/notices_android.py` | The notices that ship in the APK |
| `android/app/build.gradle.kts` | `minSdk` 34, `targetSdk` 35, `arm64-v8a`, the Chaquopy block, signing |
| `android/app/src/main/java/ai/nodemode/formwav/MainActivity.kt` | The WebView, the microphone, choosing files (`ACTION_OPEN_DOCUMENT`), saving, the Termux bridge |
| `android/app/src/main/java/ai/nodemode/formwav/Engine.kt`, `EngineProvider.kt` | Starts Python once per process; publishes the engine's address, window key and `/mcp` |
| `android/app/src/main/java/ai/nodemode/formwav/Files.kt`, `FormwavApp.kt` | Outgoing files in the cache, the application class |
| `android/app/src/main/java/ai/nodemode/formwav/Termux.kt` | The suite's shared Termux bridge (`com.termux.RUN_COMMAND`) |
| `backend/formwav_android.py` | Starts the engine in a thread on a free port; points FFmpeg at the native library folder |
| `backend/requirements_android.txt` | numpy from Chaquopy's repository (1.26.2), the built wheels, the rest pure Python |
| `android/README.md`, `android/HASHOUT_LOG.md` | The app's own notes and log |

## How the APK is built

`setup/build_android <version>` needs Java 17, the Android SDK (`ANDROID_SDK_ROOT`), Node 22, Python 3.13 as `python3.13` (Chaquopy's build Python must match the app's) and Rust with the `wasm32-unknown-unknown` and `aarch64-linux-android` targets; it installs NDK 28.2 unless `NDK_HOME` names one. It builds the window with its WebAssembly core, the Android wheels, stages the engine for Chaquopy, downloads formai-binaries' `aarch64-linux-android` FFmpeg (from release 7.1.5-3), checks every file against `backend/app/ffmpeg_record.py` and places `libffmpeg.so` and `libffprobe.so` in `jniLibs` (the only place Android lets an app run a program from), writes the notices and runs Gradle. Without that FFmpeg the build stops, unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1`.

The APK is signed with the release key when `FORMAI_ANDROID_KEYSTORE`, `FORMAI_ANDROID_KEYSTORE_PASSWORD`, `FORMAI_ANDROID_KEY_ALIAS` and `FORMAI_ANDROID_KEY_PASSWORD` are set (formcompiler sets them for every Form APK, so each installs over the one before), and with Android's debug key otherwise. In formcompiler, its registry file apps/formwav.json declares the extra with Python 3.13, Java 17 and `setup/build_android "$FORMCOMPILER_VERSION"`.

## What works and what does not

| Area | On Android |
|---|---|
| Editing, mixing, formwav's own effects and instruments, export | Works; the page picks the desktop layout (1024dp or wider with a mouse), a touch layout from 600dp, or one column |
| Recording | The device's microphone |
| Saving and exporting | Every save goes through `ACTION_CREATE_DOCUMENT`: the window hands the file to `FormwavAndroid.save`, which writes it to the cache and opens Android's save sheet so the person picks the place and name (a share sheet only when no picker exists) |
| Desktop plug-ins (CLAP, VST3, LV2, LADSPA, AU) | Not available; the plug-in lists say so |
| Terminal tabs in the dock | Not in the app. Claude Code, Codex, OpenCode and Grok Build start in **Termux** when Termux has them, through `Termux.kt`; Preferences, Agents lists what it finds or the two steps to set Termux up |
| In-app agent | Works with any provider in Preferences, Keys and Models; Ollama by its address |
| Speech detection | Not available: ONNX Runtime has no Android build |
| Opening a file from another app | Not offered: there are no VIEW or SEND intent filters; files come in through the window's file chooser |

The engine's data lives in the app's private storage, in the folder files/Formwav on the device.

## The contract

1. `Termux.kt` is the suite's shared file: copy a new version over it with only the package line changed.
2. A save never writes outside the app without the person choosing the place through `ACTION_CREATE_DOCUMENT`.
3. A package added to the engine must have an Android wheel or be pure Python, or the feature must say it is unavailable on Android, as speech detection does.

## Gotchas

- numpy on Android is 1.26.2 while the desktop has 2.5.2; avoid numpy 2-only calls in the engine.
- v2.48.0's Android build stopped because its FFmpeg record named 7.1.5-2, which has no Android build; v2.48.1 moved to 7.1.5-3.
- `android/README.md`'s "What Android does not have" predates the Termux bridge; the table above reflects the code.

## Related

[[Releasing]] · [[Agents-and-MCP]] · [[Engine-Service]]
