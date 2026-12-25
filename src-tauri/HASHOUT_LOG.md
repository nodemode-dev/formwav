# HASHOUT_LOG · src-tauri

Context for the desktop shell lives here rather than in code comments.

### src/main.rs, src/close_guard.rs, capabilities/default.json (its description) · a session file opened with the app asks first (v2.49.2) {#open-asks}
- refers-to: src/main.rs :: open_session; src/close_guard.rs :: hand_over; ../frontend/src/ui/desktop.ts :: guardClose; ../frontend/src/ui/projects.ts :: giveFile
- kind: fix
- logged: v2.49.2 · 2026-12-25

A second .fmw opened from the file manager navigated the window to `?open=`, which replaced the page, its unsaved changes and its undo history without a question: a navigation is not a close, so the guard never saw it. A page that has armed the guard gets the path as the event `fw-open-file` now and opens the file itself, after asking. A page that does not listen yet is still navigated. Listening was already allowed, so no permission is added. The window is brought back from the taskbar as well, or nobody would see the question.

### src/close_guard.rs · a second Close while the question is open keeps the window (v2.49.2) {#close-again}
- refers-to: src/close_guard.rs :: ASKING_LIMIT, CloseGuard.asking, answered, close_guard ("ready", "ask"), on_event; ../frontend/src/ui/desktop.ts :: guardClose
- kind: fix
- logged: v2.49.2 · 2026-12-25

The way out for a stuck page (#close-guard) let the next close through eight seconds after an unanswered request, and a page that was showing its question, or saving before it closes, counted as unanswered: thinking for ten seconds and pressing Close again dropped the work. "ask" is an answer now. Every further request reaches the page again, and a page that is still asking or saving says "ask" again, so the window stays however long that takes. A page that never answers is still let go after eight seconds. Once a page has said "ask" the limit is 60 seconds: its own window.confirm (a session saved elsewhere) stops its scripts, and it cannot answer while that is open. "ready" clears both, for a page that reloaded while it was asking.

### src/browser_menu.rs (new), src/main.rs · no browser menu inside an extension's panel (v2.49.1) {#browser-menu-frames}
- refers-to: src/browser_menu.rs (the family's file, copied as it is) :: FRAMES; src/main.rs :: the main window's builder
- kind: fix
- logged: v2.49.1 · 2026-12-23

An extension's panel is a sandboxed frame without our origin, so the page's rule (../frontend/HASHOUT_LOG.md#browser-menu) cannot reach it. The shell runs one script in every frame of the main window, which hides the browser's menu except where text is typed; a frame's own right-click menu still opens. It does nothing in the window's own page, writes nothing into the extension's files, and needs no command, capability or change to the sandbox. A browser tab has no shell, so a panel there keeps the browser's menu.

### src/menu.rs, src/close_guard.rs · Quit on a Mac asks first (v2.49.1) {#quit-asks}
- refers-to: src/menu.rs :: QUIT, application_menu, on_event; src/close_guard.rs :: quit, close_guard ("ask"); ../frontend/src/ui/desktop.ts :: guardClose; ../frontend/src/ui/projects.ts :: confirmClose
- kind: fix
- logged: v2.49.1 · 2026-12-23

The application menu's Quit was the system's own item, which ends the app without a CloseRequested, so the guard (#close-guard) never held it and a running take or unsaved changes went without a question. It is a plain item with the same name and shortcut now, and it closes the main window, the app's last one, through the guard. A page that has not armed the guard ends the app at once, as before. Quit from the Dock and a log-out still end the app without asking: they do not pass through the menu.

Quit, like a close from the taskbar, can reach a minimised window, where nobody would see the question. The page says "ask" just before it asks, and the shell brings the window forward then, so a window that closes without a question never comes up first.

### src/engine_start.rs, src/main.rs · the engine's Fortran runtime leaves stdin alone on Windows (after v2.48.5) {#fortran-stdin}
- refers-to: src/engine_start.rs :: FORTRAN_STDIN; src/main.rs :: the sidecar's environment
- kind: fix
- logged: after v2.48.5 · 2026-12-21

On Windows the shell starts the engine with GFORTRAN_STDIN_UNIT=-1, the second of two guards against the 90 second start; ../backend/HASHOUT_LOG.md#stdin-deadlock has the cause and the first guard. `kill_backend` is unchanged: it still closes the engine's stdin and waits for it to leave.

### src/engine_start.rs, src/main.rs · the desktop's titlebar on Linux (v2.46.0) {#desktop-titlebar}
- refers-to: src/engine_start.rs :: desktop_titlebar; src/main.rs :: the main window's builder
- kind: feature
- logged: v2.46.0 · 2026-12-15 · contract C4

On Linux the main window is made with decorations when the engine's settings.json holds desktopTitlebar true (Preferences, Workspace, Use the desktop's titlebar), and the page is told by window.__FORMWAV_DESKTOP_TITLEBAR, so it draws no caption buttons and no drag region and its row of menus sits under the desktop's bar. The shell reads the file when it makes the window, so a change shows at the next start: a live switch would need a new command for the page, and capabilities/default.json is not to grow. Windows and macOS are unchanged. cargo check passed here (with empty stand-ins for the sidecars in the ignored binaries folder, which tauri's build step requires).

### src/engine_start.rs, src/main.rs, tauri.windows.conf.json, ../build_windows_app.ps1 · the Windows engine is a program and its folder, and a start that runs out says whether the engine ever ran (v2.45.5) {#engine-folder}
- refers-to: src/engine_start.rs :: log_length, lines_since, mark_log, logged_this_start, message, LOG_MARK, LOG_READ_MAX; src/main.rs :: engine_failed, setup (mark_log before the spawn); tauri.windows.conf.json :: bundle.resources binaries/formwav-engine-files; ../build_windows_app.ps1 :: the PyInstaller step, the selfcheck, the placing step
- kind: fix
- logged: v2.45.5 · 2026-12-15 · a report on X: on Windows, "FormWav could not start: it waited 90 seconds for its engine to say which address it serves on and that did not happen. The engine wrote nothing before that."

On Windows the engine was a PyInstaller one-file program (about 80 MB packed): at every start its bootloader unpacked the whole engine into a new folder under %TEMP% before Python ran, and security software that scans or holds new executables and libraries as they are written works through every one of them. Nothing the engine prints can come before that, so a slow unpack looked exactly like the report: 90 seconds and not one line. The 90 seconds (D1, #address-wait below) was never measured against a slow Windows disk or a scanning antivirus. The engine is now built `--onedir` with `--contents-directory formwav-engine-files`: `formwav-engine.exe` stays the sidecar (externalBin, so it is still the file formcompiler signs and the one hooks.nsh stops by its image name), and its folder is a resource mapped as a directory, which Tauri copies with its structure (tauri-utils' map walk) and formcompiler's portable.py copies whole (a key without a glob), beside the program, where PyInstaller's bootloader looks for it by that fixed name whatever the program is called. Nothing is unpacked at a start any more, the files are scanned once when installed, and the process the shell starts and holds in its job is the Python process itself, not a bootloader with a child. macOS and Linux keep their one-file engines; nothing was reported there.

The report could not say whether the engine never ran or ran and then hung, because the dialog shows only what the engine printed on its pipes. The engine's first act is its log's line "engine started, pid N, data folder ..." (desktop_entry.start_logging), so the shell now notes the log's length just before it starts the engine (mark_log; a OnceLock, one start per run) and, when a start fails with nothing on the pipes, reads what the log gained since (lines_since: at most the last 64 KB, from the start of the file when it is shorter than the mark, as after a rotation at 1 MB; the same Tail as the pipes, so never the window key, at most 12 lines of 300 characters). A wait that runs out with nothing in the log says the engine never started running and names security software as a cause that can do this; with lines, it says the engine started and shows them. An engine that ended keeps "The engine wrote nothing before that." when its log has nothing either. The cause on the reporter's machine is not known; the dialog of the next such report will say which of the two it was.

Checked here (Linux): engine_start.rs compiled alone with rustc --test, its four tests pass; a scratch copy with checks of the new functions (the mark, appended lines, the key line left out, a rotated log, a missing log, both new sentences) passes, kept outside the repository. The shell crate itself is not compiled here (no WebKitGTK in this sandbox); main.rs changes in three lines. Not run: a Windows build, the installer's layout of the folder, the portable zip, a start under Defender.

### src/close_guard.rs, src/main.rs, build.rs, capabilities/default.json, permissions/autogenerated/close_guard.toml · every close asks first (v2.45.0) {#close-guard}
- refers-to: src/close_guard.rs :: CloseGuard, close_guard, on_event, ASK_LIMIT; src/main.rs :: mod close_guard, on_window_event, manage, the invoke handler; build.rs :: APP_COMMANDS; capabilities/default.json :: allow-close-guard
- kind: fix
- logged: v2.45.0 · 2026-12-11 · issue #48, Close quits without saving

The main window's CloseRequested (Alt F4, the window manager's button, the caption's Close) is held while the page has armed the guard with close_guard ready; the shell emits fw-close-requested and waits. The page asks about unsaved changes and answers close (the guard lets the next close through and closes the window) or stay (the guard rearms). If the page has not answered within ASK_LIMIT (8 s) of a request, the next close goes through, so a page that has hung never traps the window; a page that never armed the guard (a load failure) closes at once. close_guard off disarms. The capability list gains one command for this (CLAUDE.md records the owner's instruction for it); the permission file is generated by the build and kept with the others.

### src/ui_scale.rs, src/main.rs, build.rs, capabilities/default.json, Cargo.toml, Cargo.lock · the interface size is the window's page zoom (v2.43.0) {#ui-scale}
- refers-to: src/ui_scale.rs (the family's file) :: saved, apply, ui_scale_get, ui_scale_set; src/main.rs :: the invoke handler, the main window's on_page_load; build.rs :: APP_COMMANDS; capabilities/default.json; Cargo.toml (serde_json, already in the lock through Tauri; the lock gains the one dependency line)
- kind: feature
- logged: v2.43.0 · 2026-12-10 · the FormAI suite sprint

The scale is kept in `ui-scale.json` in the app's config folder and set as each web view's page zoom, so text stays sharp and each monitor's own scaling still applies. `apply` runs on every page-load event of the main window (started and finished; setting the same zoom again changes nothing), before the existing traffic-light placement, so a reload never paints at 100% first. The page reaches the two commands and `core:webview:allow-set-webview-zoom` through the window's capability; CLAUDE.md's list names them. `cargo check --locked` passes on Linux.

### src/desktop_entry.rs, src/main.rs, build.rs, capabilities/default.json, permissions/autogenerated · the AppImage adds itself to the applications menu (v2.43.0) {#desktop-entry}
- refers-to: src/desktop_entry.rs (the family's file); src/main.rs :: DESKTOP, desktop_entry_status, desktop_entry_set (Linux, and stubs elsewhere answering outcome none), the managed DesktopEntry, setup (sync after the splash is rounded); build.rs :: APP_COMMANDS; capabilities/default.json
- kind: feature
- logged: v2.43.0 · 2026-12-10 · the FormAI suite sprint

In a Linux AppImage, the first start writes `~/.local/share/applications/ai.nodemode.formwav.desktop` (name FormWav, the catalogue's summary "Audio editing: record, edit, repair, mix and export.", categories `AudioVideo;Audio;AudioVideoEditing;`, the AppImage's path, StartupWMClass from the executable's name) and copies the AppImage's icons into the user's hicolor theme; later starts refresh it when the AppImage moved. `desktop-entry-off` in the config folder turns it off. `sync` runs in `setup`, which comes after `system_wayland::use_system_wayland` has restarted the program when it needed to. deb and rpm installs, macOS and Windows get outcome none.

The page may call the two new commands: they are added to APP_COMMANDS, which generates their allow permissions (committed like the other four), and to the window's capability. CLAUDE.md's list of the page's commands names them. `cargo check --locked` passes on Linux; not run inside a real AppImage.

### src/system_wayland.rs, src/main.rs · the Linux AppImage starts on Wayland desktops with the system's Wayland libraries (v2.43.0) {#system-wayland}
- refers-to: src/system_wayland.rs :: use_system_wayland; src/main.rs :: main (the first call, Linux only)
- kind: fix
- logged: v2.43.0 · 2026-12-10 · the FormAI suite sprint, FormVis 2.10.1's file

Fixed: Linux AppImage no longer crashes at start on Wayland desktops; it uses the system's Wayland libraries when present; FORMWAV_BUNDLED_WAYLAND=1 keeps the AppImage's own copies; deb, rpm and Flatpak are not affected.

The file is FormVis's, with the variable named for this app (`FORMWAV_BUNDLED_WAYLAND`) and its one message led by `formwav:`. `main` calls it before anything else, ahead of `reveal::mark_launch`, since it may start the program once more with the system's libraries in `LD_PRELOAD` and the launch time should be the second start's. Inside an AppImage only; elsewhere it returns at once. `cargo check` passes on Linux; not run on a Wayland desktop.

### windows/hooks.nsh, tauri.conf.json · the Windows installer stops a running engine and its helpers before it replaces or removes files (v2.43.0) {#nsis-engine-stop}
- refers-to: windows/hooks.nsh :: NSIS_HOOK_PREINSTALL, NSIS_HOOK_PREUNINSTALL; tauri.conf.json :: bundle.windows.nsis.installerHooks
- kind: fix
- logged: v2.43.0 · 2026-12-10 · the FormAI suite sprint, after formpdf

An engine left running (a window closed while it was still ending, or a crash of the shell) held `formwav-engine.exe` open, and the installer stopped with an error that the file could not be written. Both hooks now run the system's `taskkill.exe /F /T /IM` on each program the app ships through `externalBin` (formwav-engine, fwhost, fwnyq, fwvamp and fwlv2, the names Tauri gives them in the install folder), take nsExec's result off the stack and wait 800 ms for Windows to let go of the files. A program that is not running only makes taskkill say so. The bundle targets are unchanged. Not run on Windows.

### src/win_job.rs, src/engine_start.rs, src/main.rs, Cargo.toml, Cargo.lock · the engine ends with the app on Windows, and a failed start says why (unreleased, after v2.29.0) {#engine-start}
- refers-to: src/win_job.rs :: hold_pid, wait_gone, LEAVE_WAIT, end; src/engine_start.rs; src/main.rs :: kill_backend, start_limit, engine_failed, setup (the start and the reading loop); Cargo.toml (windows-sys); Cargo.lock (formwav-desktop's list)
- kind: fix
- logged: unreleased · 2026-11-20

The Windows half of the family's start and stop pattern (work/WINDOWS_APP_SPEC.md sections 2 and 3), taken from FormVis because FormWav starts its engine the same way, through tauri-plugin-shell, so there is no `std::process::Child`: the job takes the engine by its process id (`hold_pid`, FormVis's addition). `win_job.rs` is FormVis's file with one more function, `wait_gone`; `engine_start.rs` is FormVis's with FormWav's names and FormWav's data folder rule, which mirrors `backend/desktop_entry.py` :: `user_data_dir` line for line: FORMWAV_DATA_DIR when it is set and not empty, taken as given; otherwise `ai.nodemode.formwav` under `~/Library/Application Support` on macOS, under APPDATA (or the home folder when APPDATA is not set) on Windows, under XDG_DATA_HOME (or `~/.local/share`) elsewhere. The engine reads no folder from the command line and has no portable mode, so FormVis's `named_folder` and portable marks are not carried over. The unit test `the_log_is_where_the_engine_writes_it` holds the rule.

Why `wait_gone`: FormWav's quit does not kill the engine, it drops the child, which closes the engine's stdin; the engine then ends and its one-file bootloader removes the unpack folder (about 90 MB; the entry "ending the engine by closing its stdin" below). The job is made with kill-on-close, so if the shell ended right after dropping the child, Windows would end the bootloader before it had removed that folder. So on Windows `kill_backend` drops the child, waits up to five seconds (`LEAVE_WAIT`, the same five seconds the engine's own lock gives a leftover engine) for the engine's process to end, and only then calls `end()`, which ends whatever is still in the job. A process id that cannot be opened counts as gone.

The start: a missing sidecar or a spawn that fails no longer panics; it shows the dialog. The reading loop is FormVis's: one channel carries the engine's events and the two limits (90 seconds for the address, D1, then 10 for the key), every line goes to a `Tail`, an engine that ends gives its exit code from `Terminated` and one more second for its last lines, and the dialog shows the sentence, the engine's last lines, the exit code where there is one, and the log's path. It is shown before the splash closes, so the last window never closes first. A window that fails to build now takes the same path; before, the splash closed and the app stayed with no window. A second copy of FormWav: its engine meets the lock and exits 2 with "formwav is already running on [folder] (engine process N)."; the dialog says that another copy of its engine holds its data folder, with that line under it. This replaces the start state, the two timer threads and ADDRESS_WAIT of the entries below.

`windows-sys` 0.61 (0.61.2 in the lock, the version 13 packages there already use), Windows only, with the four features of the spec. The lock line was added by hand and proved: Cargo.toml and the old lock in a scratch folder with stub sources, `cargo update --workspace` there gave a lock identical to this one. Checked in the scratch crate (both files through `#[path]`): `cargo check --target x86_64-pc-windows-msvc`, no error and no warning; `cargo test` 4 passed. The shell itself was not compiled here.

### src/main.rs · the shell waits 90 seconds for the engine's address (unreleased, after v2.28.0) {#address-wait}
- refers-to: src/main.rs :: ADDRESS_WAIT, setup (the address timer beside the key timer)
- kind: fix
- logged: unreleased · 2026-11-20

The owner's decision for the family (D1): every shell waits 90 seconds for the engine's address. FormWav had no limit (the entry below this one's neighbour, "the engine has as long to start as before", took the 10 seconds off the address and left only the key's). A thread started with the engine sleeps ADDRESS_WAIT and then takes the same start state the key timer uses from START_WAITING to START_TIMED_OUT; only one of the reading loop, the key timer and this timer can settle it, so a start that ends in time, an engine that ended early, and a key that came late each still end the way they did. On a time-out the shell shows the dialog it shows for any failed start. A first start of a one-file engine unpacks it first; nobody measured that here on a slow Windows disk, so 90 seconds is the owner's number, not one seen. Not compiled here (rustfmt parses the file and reports no new place to format).

The other half of that decision (D3, a Windows engine frozen with `--noconsole`) is not done in FormWav, on purpose: the shell starts the engine through tauri-plugin-shell 2.4.0, which spawns it with CREATE_NO_WINDOW (its `src/process/mod.rs`), so the engine already shows no console window, and the programs the engine starts (ffmpeg and the others, about forty places, none with CREATE_NO_WINDOW of their own) share that hidden console. Frozen with `--noconsole` the engine would have no console, and each of those programs would open a console window of its own while it runs.

### src/main.rs · the engine is told which process started it (unreleased, after v2.28.0) {#shell-pid}
- refers-to: src/main.rs :: setup (the sidecar's environment)
- kind: fix
- logged: unreleased · 2026-11-20

The engine is spawned with FORMWAV_SHELL_PID set to the shell's own process id, one `.env` line beside the others, as FormCut's shell does (063b94fa). The engine of this version needs it (backend/HASHOUT_LOG.md #engine-start-lock): without it a packaged engine takes itself for one started alone and opens the app instead of serving; with it the engine leaves when the shell is gone and the next start can tell a leftover engine from a live one. `std::process::id()` is u32 and `to_string()` gives the String that `Command::env` takes as `AsRef<OsStr>`, like the other values there. Not compiled here: the shell cannot be built on this machine.

### src/main.rs · the engine has as long to start as before; the 10 seconds cover only the key (unreleased, after v2.26.3)
- refers-to: src/main.rs :: KEY_WAIT_AFTER_ADDRESS, START_WAITING, START_SETTLED, START_TIMED_OUT, setup (the reading loop and its key timer)
- kind: fix
- logged: unreleased · 2026-11-19

The entry below put a 10 second thread on the whole start, counted from the spawn. On origin/main the shell had no limit
on how long the engine took to print its address, and a first launch of the frozen engine (cold disk, antivirus scan,
unpacking) can take longer than 10 seconds, so a healthy app would have shown "failed to start". The rule now is the
family's: no limit until the address line has arrived, then at most 10 seconds (`KEY_WAIT_AFTER_ADDRESS`) for the key,
then the existing `engine_failed` path with no window. An engine that ends before its address still fails at once, as
on origin/main. The engine prints the key on stdout, flushed, before uvicorn logs its address on stderr (seen by running
backend/desktop_entry.py with the packaged-mode variable), but the two pipes are read as separate events, so the address
event can be handled before the key event; the timer covers exactly that and an engine too old to print a key. The timer
is a plain thread started once, when the address first arrives without a key. One `AtomicU8` decides who ends the wait:
whoever moves it from `START_WAITING` first wins, by `compare_exchange`. The loop moves it to `START_SETTLED` after it
ends and then opens the window or takes the failure path; the timer moves it to `START_TIMED_OUT` and then takes the
failure path. The loser does nothing, so the failure path runs at most once, and once the window path has begun the
timer can no longer fire. If the timer wins, the loop is still waiting on the receiver and returns without opening a
window when it ends. Still only std plus what the shell already uses (tauri 2.12.1 and tauri-plugin-shell 2.4.0 in
Cargo.lock); Cargo.toml and Cargo.lock are unchanged. Not compiled here (no WebKit): `rustfmt --edition 2021 --check`
parses the file and reports differences only in lines this change does not touch. The loop's logic was copied into a
scratch crate under /tmp (tokio 1.53.1 only) and run against fake event streams; see the build report.

### src/main.rs · the wait for the engine's key line ends after 10 seconds (unreleased, after v2.26.3; replaced by the entry above)
- refers-to: src/main.rs :: ENGINE_START_LIMIT, engine_failed, setup (the watcher thread, the reading loop's end)
- kind: security
- logged: unreleased · 2026-11-19

The earlier entry reasoned that the reading loop could not wait forever; that was an argument about the engine's order
of output, not a limit, and an engine that stays alive but silent would have held the splash open for ever. A plain
thread now sleeps `ENGINE_START_LIMIT` (10 seconds, the family value) and, if the loop has not finished by then (an
`AtomicBool` the loop sets when it ends), takes the existing "The formwav engine failed to start" path: the splash
closes, the dialog shows, the engine is told to end and the app exits. The path is now `engine_failed`, which the loop's
own failure branch calls too. The window opens only when the loop has the port and the key: an engine that ended with a
port but no key also takes the failure path. A thread and a flag rather than a timeout around `rx.recv()`, because
that needs tokio's timer, which is not a direct dependency of this crate and adding it would change Cargo.lock; nothing
is added to Cargo.toml or Cargo.lock. Risk to watch: a first start of the frozen engine on a slow disk or with a
scanning antivirus can take more than 10 seconds before its first line. Not compiled here (no WebKit in the sandbox);
`rustfmt --edition 2021 --check src/main.rs` parses it, and the only differences it reports are in lines this change
does not touch.

### src/main.rs · the window gets the engine's window key (unreleased, after v2.26.3)
- refers-to: src/main.rs :: setup (the sidecar's env, the reading loop, the main window's builder)
- kind: security
- logged: unreleased · 2026-11-19

The engine is started with `FORMWAV_WINDOW_KEY_STDOUT=1`, so it prints `formwav-window-key: <key>` to its standard
output, flushed, before uvicorn starts (backend/desktop_entry.py). The reading loop takes the key from Stdout events
only (pattern `formwav-window-key: ([A-Za-z0-9_-]{32,})`) and the port from either stream, and stops once it has both
or when the engine ends. It cannot wait forever: the key line is written before the server exists, so by the time the
address appears the key is already in the stdout pipe, and an engine that ends gives Terminated. The main window gets
one `initialization_script` (tauri 2.12.1, the version in Cargo.lock: `WebviewWindowBuilder::initialization_script(impl
Into<String>)`, read in the crate source) that sets `window.__FORMWAV_WINDOW_KEY` only when `location.origin` is the
engine's own `http://127.0.0.1:<port>`; the page reads it once and deletes it (frontend/src/io/window-key.ts).
Nothing here logs or forwards the engine's standard output. Not compiled here (no WebKit in the sandbox); `rustfmt
--emit stdout` parses it.

### capabilities/default.json · a double click on the title row maximizes on Windows and Linux (v2.26.2)
- refers-to: capabilities/default.json :: permissions (`core:window:allow-internal-toggle-maximize`), description; ../frontend/src/ui/desktop.ts :: the title row's `data-tauri-drag-region`
- kind: fix
- logged: v2.26.2 · 2026-11-10

Tauri's drag-region script (tauri 2.12.1, the version in Cargo.lock: src/window/scripts/drag.js) invokes
`plugin:window|internal_toggle_maximize` on a double click of a `data-tauri-drag-region` element, not `toggle_maximize`.
That command's permission is in `core:window:default`, which this capability deliberately does not grant, so the double
click on the frameless window's title row did nothing. `core:window:allow-internal-toggle-maximize` is granted beside
`allow-toggle-maximize`; the command only maximizes or restores the calling window when it is resizable, and it is the
caption behaviour the title row is meant to have. Checked: the permission is listed in tauri 2.12.1's
permissions/window reference and its build.rs; the JSON parses. Not run: no desktop build here.

### capabilities/default.json · the page no longer gets shell execute or the dialog plug-in (v2.26.2)
- refers-to: capabilities/default.json :: description, permissions (`dialog:default` and `shell:allow-execute` removed); src/main.rs :: the sidecar spawn and the engine-failure dialog
- kind: fix
- logged: v2.26.2 · 2026-11-10

The capability granted the window `dialog:default` and `shell:allow-execute` for the engine sidecar, on the belief (the
2026-10-22 entry below) that main.rs needed them. A capability gates only calls from the webview; `app.shell().sidecar(...)`
and `handle.dialog()` in Rust need none. The window shows a page on any `http://127.0.0.1:*`, so any script there could
spawn the bundled engine through `plugin:shell|spawn` with its own environment and folder, and open native dialogs, which
CLAUDE.md's list of what the page may call does not include. A search of frontend/src, frontend/public, frontend/index.html,
demo/ and demos/ finds no `plugin:shell` or `plugin:dialog` call (ui/desktop.ts calls only the app commands, the window
calls and event listening), and the two plug-ins stay initialised in main.rs for its own use. Both permissions and the
description's mention of them are removed. Checked: the JSON parses. Not run: the desktop shell is not built here (no
WebKit), so the engine start and the failure dialog were not tried in the app.

### tauri.conf.json, icons/FormWav.icon · the macOS app icon follows light and dark
- refers-to: tauri.conf.json :: bundle.icon; icons/FormWav.icon/icon.json; icons/FormWav.icon/Assets/light.png, dark.png
- kind: decision

The family's icon set has a light and a dark FormWav tile, and the dock icon should follow the system's appearance as the page's mark does. `icons/FormWav.icon` is an Icon Composer document: one layer whose image is light.png by default and dark.png for the dark appearance (`image-name-specializations`), with glass, specular and translucency off so the art shows as drawn. The tauri-cli this repo pins (2.12.1, build_macos_app) compiles a `.icon` listed in bundle.icon into Assets.car with actool and names it in Info.plist when actool is version 26 or newer (Xcode 26); on an older Xcode it logs that and leaves the app with icon.icns alone, which stays the icon on macOS before 26. The layers are 1024 px full-bleed squares cut from inside each tile's rim (3.5 percent in from the tile's edge), so the system's own mask draws the corners: dark from the 1024 px art (assets/formwav_icon.png), light from the 256 px kit art (the largest that exists) scaled up. The codegen picks the window icon by file suffix (.png, .icns, .ico), so the folder entry changes nothing there; cargo check passes. Not run here: the macOS build (Linux container).

### src/menu.rs, build.rs, capabilities/default.json, src/traffic_lights.rs, ../frontend/public/splash.html · the system menu bar from the page's menus, a 38 px title row, the Starting FormWav splash (v2.25.0)
- refers-to: src/menu.rs :: Entry, entry, with_menus, set_menu, application_menu; build.rs :: APP_COMMANDS; capabilities/default.json :: allow-set-menu; src/traffic_lights.rs :: ROW
- kind: decision
- logged: v2.25.0 · 2026-11-08

The redesign puts every menu (File, Edit, View, Track, Clip, Event, Transport, Extensions, Settings) in the macOS menu bar after an application menu (About FormWav, Preferences... Cmd+comma, Hide, Quit), built the way FormVis's native-menu.ts builds its menu: one list, described by the page from its own menu pops (ui/native-menu.ts) and handed over as labels, ids and shortcuts. The brief named FormVis's `core:menu` permissions; formwav's invariant (CLAUDE.md) is that the page may call only a short list of named commands, so the page instead calls one new narrow command, `set_menu`, with a JSON description, and the shell builds the menu itself (a shortcut the system cannot parse leaves its item without one rather than losing the menu). A click returns as the event `fw-menu` carrying the item's id (`n:<menu>:<place>`, or `preferences`, `cut`, `copy`, `paste`, `select-all`), and the page clicks the item in its pop as a person would, so the in-window and system menus never differ. Only macOS calls it (the command is a no-op elsewhere, where the page keeps its in-window menu row); `core:menu` is not granted. The 38 px title row is traffic_lights.rs ROW. The splash is 360 by 200 on the window background #0a0a0a, titled Starting FormWav, with the family gradient (#F08686, #DA6FA4 at 32 percent, #B070D5 at 64 percent, #6069CD). Not run here: the macOS build (Linux container); cargo check, clippy and test pass for the portable code, and menu.rs's macOS paths are compiled only on macOS.

### tauri.conf.json, src/menu.rs · the app is FormWav and the README is the Form family template (v2.22.1)
- refers-to: tauri.conf.json :: productName, app.windows[splash].title; src/menu.rs :: build (AboutMetadata.name)
- kind: decision
- logged: v2.22.1 · 2026-11-04

README in the Form family template (Mackin's #6), merged with main. The branch named the compiled app FormWav (productName, the splash and main window titles); main had just given the bundle and the About panel the publisher and the licence. Both are kept, and the About panel's name follows the product name, so the panel reads FormWav rather than formwav.

### tauri.conf.json, src/menu.rs · the bundle and the About panel name NodeAgentc, Inc. and the licence (v2.22.0)
- refers-to: tauri.conf.json :: bundle.publisher, bundle.copyright, bundle.license, bundle.licenseFile; Cargo.toml :: authors; src/menu.rs :: build (AboutMetadata)
- kind: decision
- logged: v2.22.0 · 2026-11-03

The launch punch list (2026-11-03): the About of a downloaded app says NodeAgentc, Inc., not nodemode-ai, and lists the licence. formwav's About is the macOS application menu's panel, built in `menu.rs` with only the name, so the panel showed what Info.plist carried. The metadata now passes `copyright` ("Copyright 2026 NodeAgentc, Inc. Apache-2.0") and `license` as well. The bundle names the publisher, carries the SPDX id in its copyright line as formMCP and formskills already did, and sets `license` and `licenseFile` (`../LICENSE` from `src-tauri`); `authors` in Cargo.toml is the company, which is the .deb's Maintainer, and tauri-build writes `CompanyName` from `bundle.publisher` into the Windows version resource. The CLAP host and plugin descriptors under `native/` still say `nodemode-ai` as their vendor; they are not the desktop app's About and were left for a native change of their own. Checked here: the JSON parses; no build was run.

### tauri.conf.json · the Linux packages pull in the media plugins (v2.21.9)
- refers-to: tauri.conf.json :: bundle.linux (deb.recommends, rpm.recommends, appimage.bundleMediaFramework); formcompiler apps/formwav.json :: toolchain.linux_packages
- kind: rationale
- logged: v2.21.9 · 2026-10-31

The window plays and decodes audio through WebKitGTK on Linux (`frontend/src/audio/player.ts` AudioContext, OfflineAudioContext and AudioWorklet; `ui/media-pane.ts` audio element), which decodes with GStreamer. The deb and rpm keep their depends and now also recommend `gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good` and `gstreamer1.0-libav` (deb) and `gstreamer1-plugins-base` and `gstreamer1-plugins-good` (rpm), and the AppImage bundles the media framework, as formdeck does. formcompiler installs the base and good sets on the Linux runner so the AppImage step finds them. apt and dnf install recommends by default; `dpkg -i` and `--no-install-recommends` skip them. On Ubuntu 24.04 `libwebkit2gtk-4.1-0` already depends on base and good but only suggests `gstreamer1.0-libav` (the AAC and H.264 decoders), so the deb recommends it. The AppImage carries base and good only, since libav would copy the runner's own FFmpeg into the app. Checked: the config parses and formcompiler's `registry.py check` passes; no Linux build was run here.

### gather_macos_libs, entitlements.plist, tauri.conf.json, ../build_macos_app · the macOS app carries its helpers' libraries
- refers-to: gather_macos_libs (new); entitlements.plist (new); tauri.conf.json :: bundle.macOS.entitlements; ../build_macos_app (the gather step, macos-build.conf.json with bundle.macOS.frameworks); ../.gitignore (src-tauri/Frameworks/)
- kind: warning-context
- logged: v2.21.8 · 2026-10-30

fwnyq, fwvamp and fwlv2 loaded libsndfile, portaudio and lilv (and FLAC, Ogg, Vorbis, Opus, mpg123, LAME, serd, sord, sratom, zix through them) from /opt/homebrew. People who install formwav do not have Homebrew, a hardened-runtime app may not load a library from outside itself, and notarization refuses any Mach-O inside the app that is not signed with the hardened runtime and a timestamp. gather_macos_libs walks each helper's `otool -L` and then each copied library's, resolving absolute, `@rpath` (the file's LC_RPATHs, then Homebrew's lib) and `@loader_path` references against the original file; copies every library that is not /usr/lib or /System to src-tauri/Frameworks under the name it was referenced by (two different files with one name stop the build); sets each copy's id and rewrites every reference to `@executable_path/../Frameworks/<name>`, which from Contents/MacOS is Contents/Frameworks; signs the copies and then the helpers again (with APPLE_SIGNING_IDENTITY, `--options runtime --timestamp`; ad hoc without it, or if the identity is not in a keychain yet); then fails if any file in src-tauri/binaries or any copy still loads something outside macOS and the app, or if a helper started with no arguments is refused by dyld. src-tauri/Frameworks sits beside src-tauri/binaries as Contents/Frameworks sits beside Contents/MacOS, so that check runs before bundling. build_macos_app hands Tauri one `--config`: formcompiler's file (if any) with `bundle.macOS.frameworks` set to the gathered libraries' absolute paths (src-tauri/binaries/macos-build.conf.json); Tauri copies them into Contents/Frameworks and signs them with the app. They stay separate shared libraries, so libsndfile (LGPL-2.1) can still be replaced; LICENSES.md and NOTICE say so and ship in the bundle's resources. A static link was not taken: the helpers' macOS build has no static path, and LGPL code is kept dynamic in formwav.

entitlements.plist (bundle.macOS.entitlements, applied by Tauri to the app and its sidecars): with a Developer ID the hardened runtime is on, and the engine, a PyInstaller onefile build, unpacks Python libraries that are signed ad hoc, not with the app's team, so library validation is disabled and unsigned executable memory allowed (formvis's entitlements, for the same engine shape); formwav records, which the hardened runtime refuses without `com.apple.security.device.audio-input` (Info.plist's NSMicrophoneUsageDescription gives the reason). Not run here: no macOS machine; nothing here was built, signed or notarized.

### ../build_windows_app.ps1, ../README.md · FORMWAV_WINDOWS_SIGN_COMMAND removed; formcompiler signs Windows
- refers-to: ../build_windows_app.ps1 (the S18 `$SignArgs` block, removed); ../README.md (Desktop app)
- kind: removed-code
- logged: v2.21.8 · 2026-10-30

S18's hook read FORMWAV_WINDOWS_SIGN_COMMAND and passed it to Tauri as an inline `--config` with `bundle.windows.signCommand`. formcompiler never sets that variable: it merges `bundle.windows.signCommand` into `tauri.windows.conf.json` itself (scripts/windows_signing.py, keeping the file's `resources`, the helpers' DLLs) or puts a certificate's thumbprint in its `--config` file, and the family rule is that an app adds no Windows signing of its own (a second signCommand from the app would override formcompiler's). The block is gone and README's Desktop app section says where Windows signing comes from. Removed code, for the record:

```powershell
$SignArgs = @()
if ($env:FORMWAV_WINDOWS_SIGN_COMMAND) {
  Write-Host "Signing with: $env:FORMWAV_WINDOWS_SIGN_COMMAND"
  $Override = @{ bundle = @{ windows = @{ signCommand = $env:FORMWAV_WINDOWS_SIGN_COMMAND } } } | ConvertTo-Json -Depth 4 -Compress
  $SignArgs = @("--config", $Override)
}
```

### ../build_macos_app, ../build_linux_app, ../build_windows_app.ps1 · formcompiler's --config reaches every desktop build
- refers-to: ../build_macos_app, ../build_linux_app (the positional `--config FILE` before `tauri build`); ../build_windows_app.ps1 :: `$ConfigArgs`
- kind: warning-context
- logged: v2.21.8 · 2026-10-30

formcompiler writes its Tauri settings to a file (the updater's artifacts, public key and feed when it holds the updater key; on macOS with no Apple identity, `bundle.macOS.signingIdentity "-"`, the ad hoc seal) and hands every build `FORMCOMPILER_CONFIG_ARG`, `--config FILE` or empty (scripts/run_build.py). The macOS script ran `cargo tauri build` without it, and Linux and Windows did not pass it either, so none of those settings reached a formwav build. Each script now takes the path after `--config ` whole (spaces kept, rather than splitting the variable on words), refuses any other shape, and passes `--config FILE` to `tauri build`; empty passes nothing, as before. Not run here: no build was run.

### ../build_macos_app, ../build_linux_app, ../build_windows_app.ps1 · the Tauri CLI pinned to 2.12.1
- refers-to: ../build_macos_app (TAURI_CLI_VERSION); ../build_linux_app :: `tauri`; ../build_windows_app.ps1 :: `$Tauri`
- kind: rationale
- logged: v2.21.8 · 2026-10-30

The macOS build installed `tauri-cli --version '^2'` whenever `cargo tauri` was missing, which on a fresh runner is every build, and any 2.x the registry had that day. The CLI is now pinned to 2.12.1, the version of the tauri crate in Cargo.lock (the form family pairs tauri 2.12.1 with CLI 2.12.1), and installed (with --force, over a cached other version) only when `cargo tauri --version` does not print `tauri-cli 2.12.1`. Linux and Windows keep cargo's CLI when one is installed and otherwise run the npm package at the same exact version instead of `@^2`. Not run here: no build was run.

Last updated: 2026-10-22 · splash, boot reveal, overlay title bar, caption buttons and native macOS menu (UI_GAP_PLAN phases 8 and 9), ported from formvis's shell. Decisions and reasons. (1) reveal.rs is formvis's unchanged except the done hook, `window.formwavSplashDone`, which splash.html defines; SPLASH_MIN 2600 ms, BAR_FINISH 220 ms, FALLBACK 20 s, background #0a0a0a so no white frame shows. `mark_launch` is first in main so the minimum counts from launch; `round_splash` is first in setup; the main window is built with `.visible(reveal::BUILD_VISIBLE)` and `.background_color(reveal::BACKGROUND)`, `conceal` runs right after build, and the splash is closed only in `show_main` and when the engine fails (before its dialog) or the window fails to build. (2) The splash window is declared in tauri.conf.json exactly as formvis (360x200, no decorations, centred, transparent, no shadow, hidden) with `macOSPrivateApi` true and the `macos-private-api` Tauri feature, which transparency on macOS needs; its url `splash.html` is served from frontend/dist because Vite copies frontend/public. The splash page uses formwav's own waveform logo in the accent green (#50e2a5) and a bar from #50e2a5 to #f97316, formwav's audio colour to its accent, literals being allowed in that standalone page. (3) macOS code (objc2, objc2-app-kit: round_splash, set_seen, traffic lights, text_edit's first-responder send) is behind cfg(target_os = "macos") as in formvis and was not compiled on the Linux machine this was written on. (4) traffic_lights.rs ROW is 40, not formvis's 38, because formwav's title bar row is 40 px; LEFT stays 14 and the page leaves 78 px (desktop.css) for the three buttons. They are re-placed on resize, focus, theme and scale changes, on page load, after reveal and after each `set_window_title`. (5) The page may call exactly `app_ready`, `set_window_title` and `text_edit` (build.rs lists them so Tauri generates their allow permissions) plus the window calls the caption buttons need and event listening. `core:default` is deliberately not granted: it would also open the app, path and window getters to a page served from a loopback port, which the owner did not approve; the event listen and unlisten permissions alone let the page hear the menu. remote.urls is http://127.0.0.1:* and the capability description and CLAUDE.md say so. The dialog and sidecar permissions are unchanged and are used from Rust. (6) Files dropped on the window reach the page as DOM drops: `.disable_drag_drop_handler()`, as formvis. (7) Windows and Linux windows are built with `.decorations(false)` so the page's caption buttons replace the system frame; formvis flips it at run time with set-decorations, which would need one more page permission, and building without a frame needs none. A double click on the title bar maximizes through Tauri's own drag-region script (it handles detail 2), so the page adds no second handler that would toggle twice. (8) The native macOS menu is built in Rust (menu.rs) instead of formvis's JavaScript menu API, so no menu permission is needed: formwav (About, Preferences with Cmd+, , Hide, Quit) and Edit (Undo, Redo, Cut, Copy, Paste, Select All). Custom items emit the Tauri event `fw-menu` with the item id; desktop.ts re-dispatches it as the DOM CustomEvent `fw-desktop-menu` (detail is the id, cancelable). With a text field focused an Edit id goes to `text_edit`, so Cmd+Z/X/C/V/A edit the field; otherwise the page may handle it and call preventDefault, and an unclaimed edit id goes to `text_edit` too. menu.rs compiles on every platform but only macOS installs it. Verified: cargo check on Linux; not verified: any window on screen, any macOS behaviour.

### icons/, ../assets/, ../frontend/public/ icons · the owner's logo everywhere (owner decision, v2.20.1)
- refers-to: icons/icon.icns, icon.ico, icon.png, 32x32.png, 128x128.png, 128x128@2x.png; ../assets/formwav_icon.png, formwav_folder_icon.png; ../frontend/public/favicon-32.png, apple-touch-icon.png, icon-192.png, logo-64.png, logo-256.png
- kind: rationale
- logged: v2.20.1 · 2026-10-22

The owner sent the real logo (a 1024 px PNG: the f with a waveform running from it and a note head, pink to violet, on a rounded dark tile with transparent margins) and asked for it everywhere. Every icon is now made from it by the sidecar's verification/logo/make_icons.py: the app icons (icns 16 to 1024, ico 16 to 256, the PNGs) keep the tile's margin as given, as the platforms' icon grids expect; the page's marks and the browser icons are the tile cropped to its edges so it fills its box (title bar 22 px and Home 24 px from logo-64.png, the empty stage and the splash from logo-256.png, the favicon, the touch icon and icon-192). assets/formwav_icon.png is the master; the earlier vector icon (assets/formwav_icon.svg, v2.17.2's redraw below) is removed, as it was another drawing. The splash's bar now runs in the logo's colours (#6d6af0, #a86ef0, #f0607e, #f58a5e).

### icons/, ../assets/formwav_folder_icon.png, ../assets/formwav_icon.svg, ../frontend/public/ icons · the family icon (owner decision, superseded at v2.20.1)
- refers-to: icons/icon.icns, icon.ico, icon.png, 32x32.png, 128x128.png, 128x128@2x.png; ../frontend/public/favicon-32.png, apple-touch-icon.png, icon-192.png; ../assets/formwav_folder_icon.png, formwav_icon.svg
- kind: rationale
- logged: v2.17.2 · 2026-10-20

The yellow f-note moves to the form family construction: the dark tile with bloom, rim and drop shadow, and one diagonal spectrum gradient (#3A7BFF, #9A5CFF, #FF4F7A, #FFAE2B) with an extruded side, gloss, a soft blurred highlight and an inset light rim. The f-note outline is traced from the previous 1024 px icon, so the shape is the owner's own. A waveform in the rounded stroke style of the audio-waveform glyph runs into the f at its crossbar nub from the left, and a second one leaves the stem lower down on the right with one deep swing and one tall peak; the three are one shape, nudged left of centre for optical balance. The macOS .icns uses the 824 px tile inside a 1024 canvas with a 100 px margin; everything else is full bleed at its previous size, and icon.png is now a native 1024 px master, which retires the upscaled 512 px master noted under the desktop shell entry below. assets/formwav_icon.svg is the vector source. The in-app `.fw-logo` stays the currentColor waveform glyph. File names are unchanged, so tauri.conf.json's icon list and index.html's links need no edit. Landed from the owner's icon files by hand; the feat/app-icon-redesign bundle was read as the change description and not applied.

### src/main.rs, tauri.conf.json, capabilities/default.json, Cargo.toml, build.rs, icons/ · the desktop shell (owner decision, Sprint D)
- refers-to: src/main.rs :: `main`, `kill_backend`, `with_open`, `open_session`, `Backend`, `Session`; tauri.conf.json; capabilities/default.json; ../build_macos_app; ../backend/desktop_entry.py
- kind: warning-context
- logged: v1.25.0 (in progress) · 2026-10-01

The owner asked for a Tauri desktop app like the other form editors. Built to the tauri-compiler skill's shell-and-engine shape (its sidecar template and port-handshake reference): the shell starts the frozen engine (`binaries/formwav-engine`, placed by the build script with the target triple) with FORMWAV_PORT=0, reads the port the OS gave it from uvicorn's bind line on either stream, then opens one window at that loopback address, 90% of the primary monitor, centred, with a floor; if the engine ends without a port, a native message says so and the app exits instead of showing a blank window; quitting kills the engine. The page gets no Tauri API (capabilities: core defaults, the dialog, and running that one sidecar), so it is the same web app as in the browser, served by the engine from its own origin. A `.fmw` opened with the app (macOS's Opened event, or the first argument elsewhere) reaches the page as an `?open=` query on its address, held until the window exists or applied by navigating it. Icons are generated from the owner's 512 px logomark upscaled to the 1024 px master Tauri expects (the build script regenerates the set with `cargo tauri icon`); a native 1024 px master would be sharper.

### src/main.rs · FORMWAV_EXIT_WITH_STDIN, and the shell run for real
- refers-to: src/main.rs :: the sidecar's environment
- kind: warning-context
- logged: v1.25.0 (in progress) · 2026-10-01

The shell asks the engine to end when its stdin pipe closes (backend desktop_entry.py has the reason: SIGKILL reaches only the onefile bootloader, and the exit handler does not run on every ending). Verified on Linux under Xvfb at 1600 by 1000, the shell built here (cargo build, 3 min 33 s) with the frozen engine beside it: launched with a .fmw as its argument, a window titled formwav opened at 1440 by 900 at (80, 50), 90% of the screen and centred, showing formwav served by the engine with that session open ("My Take", its Music and Voice tracks and markers); closing the window and SIGKILL of the shell each left no engine process.

### src/main.rs · ending the engine by closing its stdin, not SIGKILL
- refers-to: src/main.rs :: `kill_backend`
- kind: warning-context
- logged: v1.27.0 (in progress) · 2026-10-02

Freeing a full disk turned up a 93 MB /tmp/_MEI folder: the onefile engine's unpacked self, left because its bootloader was SIGKILLed before it could remove it. The shell's quit did exactly that (CommandChild::kill is SIGKILL), so even with the engine ending on its stdin, every quit of the desktop app would have left about 90 MB in the temp folder. The shell now drops the child, which closes the stdin pipe the engine ends on (tauri-plugin-shell 2.4: CommandChild holds the stdin writer; kill sends SIGKILL), and the bootloader, still alive, removes its folder and exits. Verified on the frozen engine directly: SIGKILL of the bootloader left its unpack folder behind; closing its stdin ended both processes and removed it; afterwards no engine process and no unpack folder remained; the shell's cargo check passes with the change. Not re-run: the full shell under Xvfb with this quit path (the disk could not hold another debug build at the time); the owner's on-hardware check (after Quit, no formwav-engine process and no new _MEI folder in $TMPDIR) covers it.
