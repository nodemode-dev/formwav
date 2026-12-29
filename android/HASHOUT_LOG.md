# HASHOUT_LOG: the Android app

Newest first. Times are US Eastern.

## 2026-12-29 · 2.50.1, the engine answers its own window only

- Every app on a device can reach 127.0.0.1. `OwnWindowOnly` in `backend/formwav_android.py` wraps the whole app, so whatever is under `/api/` needs the window key, a route added later too. The desktop engine is untouched. `/mcp` keeps its own Allow question for every tool.
- Sounds, pictures and downloads cannot carry a header. The shell sets the key as a cookie (HttpOnly, SameSite=Strict) before it loads the page, and the check takes it for GET and HEAD only. A change still needs the header.
- Open: `/api/extensions/files/`, because an extension's frame is sealed, has no origin and gets no cookie, and `/api/cloud/google/callback`, which the browser opens after a sign-in and which checks its own state.
- The sockets asked for the key already.
- Run: the engine started through `formwav_android.start` on Linux without the audio core, asked with and without the key, and the built window in Chrome with the cookie. No APK was built and no device was tried.

## 2026-12-16 17:39 EST · 2.48.1, FFmpeg for Android from 7.1.5-3

- formwav 2.48.0's android extra stopped at step 4 of `setup/build_android` with "formai-binaries has no aarch64-linux-android release of ffmpeg yet": `backend/app/ffmpeg_record.py` named 7.1.5-2, which has no Android build. formai-binaries published 7.1.5-3, which adds `ffmpeg-lgpl-7.1.5-3-aarch64-linux-android.tar.gz` beside the same desktop builds.
- The record now names 7.1.5-3 and pins the Android archive's two programs and seven `.so` libraries by SHA-256. The desktop entries are unchanged: 7.1.5-3's desktop files are byte for byte those of 7.1.5-2. The record is the same file as FormVis's, FormCraft's and the other media apps' at 7.1.5-3 (compared with `diff`, no difference).
- `THIRD-PARTY-NOTICES.txt` names the release and its address as `scripts/notices.py` writes them from the record. `android/README.md` lists FFmpeg as a part of the app instead of as missing.
- The engine side was already there (the 2.46.0 entry below): `formwav_android.py` points `FORMWAV_FFMPEG` and `FORMWAV_FFPROBE` at `libffmpeg.so` and `libffprobe.so` in the native library folder.

## 2026-12-15 · 2.46.0, the first Android build (contract C5)

- FormPDF's frame copied, names changed: Chaquopy runs the engine in the app's process, a WebView shows the window, the window key goes only to the engine's own origin. Versions as the contract sets them: AGP 8.13.2, Kotlin 2.2.21, Chaquopy 17.2.0, Gradle 8.14.3, Python 3.13, NDK 28.2.13676358, Java 17, `minSdk` 34, `targetSdk` and `compileSdk` 35, `arm64-v8a` only.
- No VIEW or SEND intent filters: the engine has no route that imports a file by its path, and a filter that cannot finish what it offers was left out. Files come in through the window's own file chooser (`onShowFileChooser`).
- Saving: the window saves through links with a download name, which a WebView ignores. A document-start script hands such a link's blob or data URL to `FormwavAndroid.save`, which writes it to the cache and opens Android's save sheet. A very large export travels as base64 through the bridge, which costs memory; it is the price of leaving the window's code alone.
- FFmpeg: since Android 10 an app may run a program only from its native library folder, so a download into the data folder (the desktop's way) cannot run. The build places formai-binaries' `aarch64-linux-android` FFmpeg as `libffmpeg.so` and `libffprobe.so` in `jniLibs`, with legacy packaging so they are unpacked, and the engine is pointed at them through `FORMWAV_FFMPEG` and `FORMWAV_FFPROBE`. Every file is checked against its SHA-256 in `backend/app/ffmpeg_record.py` before it is placed, and the release's LGPL text and notices go into the APK's notices. That release and its record do not exist yet, so the build stops with "formai-binaries has no aarch64-linux-android release of ffmpeg yet; publish it first" unless `FORMAI_ANDROID_ALLOW_MISSING_BINARIES=1` (orchestrator decision 1).
- Termux (orchestrator decision 2): the shared `Termux.kt` bridge was not yet written at `/home/claude/sprint/shared/Termux.kt` when this shell was made; until it is copied in, the agent dock lists nothing on Android, which the contract allows (nothing is listed that was not found).
- numpy is 1.26.2, the newest Chaquopy publishes for Python 3.13 on Android; the desktop uses 2.5.2. No numpy 2-only call was found in the engine.
- Engine discovery (contract C9): `EngineProvider.kt` and its manifest entries are the shared files, the package line changed. `Engine` publishes the engine's address, window key and `/mcp` once it serves, clears them when the start fails, and every 30 seconds asks `formwav_android.alive()`, clearing them once the engine thread has ended (stopped or exited unexpectedly). Round 2 of the shared files: no custom permission element any more (two apps declaring the same one failed to install), the provider itself answers only callers signed with the same key, so with debug keys it answers nothing.
- The menu row stays on every layout: it is the only place every command is reached from. Contract C4 as revised accepts the window's own menu row on every Android form factor, so no app bar or overflow menu is built.
