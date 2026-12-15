# HASHOUT_LOG: the Android app

Newest first. Times are US Eastern.

## 2026-12-15 · 2.46.0, the first Android build (contract C5)

- FormPDF's frame copied, names changed: Chaquopy runs the engine in the app's process, a WebView shows the window, the window key goes only to the engine's own origin. Versions as the contract sets them: AGP 8.13.2, Kotlin 2.2.21, Chaquopy 17.2.0, Gradle 8.14.3, Python 3.13, NDK 28.2.13676358, Java 17, `minSdk` 34, `targetSdk` and `compileSdk` 35, `arm64-v8a` only.
- No VIEW or SEND intent filters: the engine has no route that imports a file by its path, and a filter that cannot finish what it offers was left out. Files come in through the window's own file chooser (`onShowFileChooser`).
- Saving: the window saves through links with a download name, which a WebView ignores. A document-start script hands such a link's blob or data URL to `FormwavAndroid.save`, which writes it to the cache and opens Android's save sheet. A very large export travels as base64 through the bridge, which costs memory; it is the price of leaving the window's code alone.
- FFmpeg: since Android 10 an app may run a program only from its native library folder, so a download into the data folder (the desktop's way) cannot run. The build places formai-binaries' `aarch64-linux-android` FFmpeg as `libffmpeg.so` and `libffprobe.so` in `jniLibs`, with legacy packaging so they are unpacked, and the engine is pointed at them through `FORMWAV_FFMPEG` and `FORMWAV_FFPROBE`. Every file is checked against its SHA-256 in `backend/app/ffmpeg_record.py` before it is placed, and the release's LGPL text and notices go into the APK's notices. That release and its record do not exist yet, so the build stops with "formai-binaries has no aarch64-linux-android release of ffmpeg yet; publish it first" unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1` (orchestrator decision 1).
- Termux (orchestrator decision 2): the shared `Termux.kt` bridge was not yet written at `/home/claude/sprint/shared/Termux.kt` when this shell was made; until it is copied in, the agent dock lists nothing on Android, which the contract allows (nothing is listed that was not found).
- numpy is 1.26.2, the newest Chaquopy publishes for Python 3.13 on Android; the desktop uses 2.5.2. No numpy 2-only call was found in the engine.
- The menu row stays on every layout: it is the only place every command is reached from, and an overflow menu of its own is not built yet.
