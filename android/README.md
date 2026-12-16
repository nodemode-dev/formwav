# FormWav for Android

FormWav on Android tablets, Samsung DeX, Chromebooks and other large-screen Android devices, and on phones. It is the same window and the same engine as the desktop app.

## How it works

| Part | What it is |
| --- | --- |
| Engine | `backend/` as it is, run inside the app by Chaquopy (Python 3.13). `backend/formwav_android.py` starts it on `127.0.0.1` at a free port, in a thread of the app's own process. |
| Audio core | `native/formwav-dsp` built for `aarch64-linux-android` with its Python feature by `setup/android_wheels.py`; the window's WebAssembly build of the same core plays and previews. |
| FFmpeg | formai-binaries' `aarch64-linux-android` build (published from release 7.1.5-3), checked against `backend/app/ffmpeg_record.py` and put in `jniLibs` by `setup/build_android`, which stops without it unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1`. |
| Window | `frontend/dist`, served by the engine and shown in an Android WebView. |
| Window key | The engine hands its key to the app, which gives it only to pages from the engine's own address, as the desktop shell does. |
| Layout | The app sets `window.__FORM_PLATFORM__` (`os`, `form`, `keyboard`, `pointer`) before the page's first script: the desktop layout on a window at least 1024dp wide with a mouse or touchpad, a touch-sized one from 600dp, one column below. |
| Shell | `app/src/main/java/ai/nodemode/formwav/`: `MainActivity` (the WebView, the microphone, choosing files, saving), `Engine` (starts Python once per process), `Files` and `FormwavApp`. |
| Packages | `backend/requirements_android.txt`: numpy from Chaquopy's repository, pydantic-core and formwav-dsp built by `setup/android_wheels.py`, the rest pure Python. |

The engine's data lives in the app's private storage (`files/Formwav`).

## What Android does not have

- Desktop plug-ins (CLAP, VST3, LV2, LADSPA, Audio Unit): they are desktop programs. The Browser's plug-in lists and Preferences say so; formwav's own effects and instruments work.
- Terminal agents and the agent dock: the in-app agent with its provider (Preferences, Keys and Models) is the agent here, Ollama by its address included.
- Speech detection: ONNX Runtime has no Android build, so the feature says it is not available.

## Build

```bash
setup/build_android 2.46.0
```

It needs Java 17, the Android SDK (`ANDROID_SDK_ROOT`), Node 22, Python 3.13 as `python3.13` and Rust with the `wasm32-unknown-unknown` and `aarch64-linux-android` targets; it installs NDK 28.2 unless `NDK_HOME` names one. The result is `release-dist/formwav-<version>-android-arm64.apk`, signed with the release key when the `FORMAI_ANDROID_*` variables named in the script are set and with Android's debug key otherwise.

## Requirements

Android 14 (API 34) or newer, 64-bit Arm (`arm64-v8a`).
