# Changelog

## 2.50.0

FormWav lines up everything that was recorded at one event, from any number of devices, by its sound.

### New

- Clip > Line up by sound works over the whole session. Put each recorder's files on a track of its own, in any order, select a clip on the best recording and run it: every recording on the other tracks, or only the other clips you selected, moves to where its sound belongs. Before, it reached two seconds and heard two minutes.
- A recorder that stopped and started again can have several clips on its track; each one is matched by itself.
- "Correct clock drift" deals with a recorder whose clock ran a little fast or slow, so that it stays in line to the end. It makes new media and keeps your original file. It needs about two minutes of shared sound to measure the error.
- The Clip tab shows the progress, has Cancel, and lists what was found for each clip: how far it moved, its clock's error, or why it stayed.
- A clip whose match may be the wrong place is not moved. Its row says to check it by ear and how far away it may belong.
- Agents: `clip.line-up-by-sound` answers with each clip's move, confidence and clock error, and says which clips to check by ear.

### Improved

- A take that began more than a second before the session's start is no longer cut there: the whole session moves later to make room. With a locked clip in the way, the take stays and is listed.

### Fixed

- A clip with several loop takes keeps each take in its place when its audio is replaced by a version of another length, as after a tempo change.
- A length just under a whole minute no longer reads 4:60.0 in the lists of media and sounds.

### Known issues

- Sound that was played twice, such as a song or a recording played back again, can match the wrong playing, and not every such match is marked as doubtful. Listen to the result; one Undo puts everything back.
- A clip that only another clip hears, or that matches by its loudness alone, counts as doubtful and is moved by hand.
- Very long days need a lot of memory: a session of 2.3 hours used about 3 GB in the window, and corrected takes add their own size. On a computer with 8 GB, line up a long day in parts.
- A take whose corrected copy would be too large, such as 100 minutes of 24-bit stereo, is moved but its clock is not corrected; its row says so.

## 2.49.1

A small fix release.

### Fixed

- Right-clicking no longer opens the browser's menu (Back, Refresh, Save as, Print) in the places that still had it: the Measure latency window, the panels of extensions in the desktop app, and the starting screen. Text fields keep Cut, Copy and Paste, and FormWav's own right-click menus work as before.
- A right-click in the terminal offers Copy and Paste. Before, it did nothing.
- Refresh and Back on the keyboard (Ctrl+R, Ctrl+Shift+R, F5 and Alt+Left; on a Mac Cmd+R, Cmd+Shift+R and Cmd+[) and a mouse's Back button no longer reload or leave the page while a take is recording or being saved. Before, they ended the take and lost it.
- Closing the window during a take asks "Close while recording?" first; Cancel keeps recording. Before, it asked only about changes already in the session, so a first take in an empty session was lost.
- On a Mac, Quit FormWav (Cmd+Q) asks about a running take and about unsaved changes first, as closing the window does. Before, it quit at once.

## 2.49.0

FormWav's agents get one simple command, its menus and Preferences work fully from the keyboard, and every key it keeps is sealed.

### New

- `formwav run mcp` starts FormWav's tools for an AI agent, the same words in every form app. An agent can now list the tools while FormWav is closed; FormWav opens when a tool needs it. Older setups keep working. `formwav run mcp --check` says what the tools are and stops.
- The menus work from the keyboard on Windows and Linux: Alt or F10 to reach them, Alt and a letter to open one, then the arrow keys, or type the start of a name. Right-click menus take the same keys.
- Long lists of choices open in FormWav's own list, with a search box, and never run off the screen.
- Preferences has "Show agent dock tour again".

### Improved

- The agent dock's tour shows once. Skipping it, closing the dock or updating FormWav does not bring it back.
- Preferences moves by its top bar and stays where you put it, and its sections fold to icons in a narrow window.
- Home's side panel resizes with the arrow keys too, and has rows for Agents and Preferences.

### Fixed

- On a computer without a password store, the keys FormWav keeps, and the sign-ins for Google Drive and Dropbox, are encrypted. Earlier versions wrote them as plain text; those are encrypted the first time this version starts.
- Windows: the programs FormWav starts, ffmpeg and the plug-in host among them, can no longer get stuck on the connection between FormWav and its engine, which stopped FormWav itself before 2.48.6.

## 2.48.6

A fix for FormWav not starting on Windows.

### Fixed

- Windows: FormWav no longer waits 90 seconds and then says "FormWav could not start". The engine kept a read of its input waiting, to notice FormWav closing, and that could stop the maths library it needs (OpenBLAS, part of NumPy) from ever finishing loading. The engine now checks its input without waiting on it. 2.48.5 did not fix this.

## 2.48.5

A fix for starting FormWav on some Windows PCs.

### Fixed

- Windows: FormWav starts on a PC where Windows' system information service (WMI) is slow or does not answer. Before, it waited 90 seconds and then said "FormWav could not start: it waited 90 seconds for its engine to say which address it serves on", at every start: the engine asked that service for the processor type and waited for an answer that never came. It now reads the processor type from Windows directly.
- The same fix keeps noise removal and the other features that load the speech and noise models from waiting on that service.

### Improved

- If the engine is still starting after 30 seconds, it writes in its log where it is, and the message FormWav shows when a start fails includes that line.

## 2.48.4

A fix for opening a session while you keep working, from issue #69.

### Fixed

- A file imported while File > Open the demo session is still making the demo no longer disappears when the demo arrives. Before, the demo replaced the session without asking again, and Undo could not bring the track back. Now formwav asks whether to replace the session that changed: Cancel keeps your track and its Undo history, OK opens the demo. With nothing done in the meantime, the demo opens as before.
- The same goes for every other way of opening a session that waits for formwav to load it: File > Open, Home's Demos and Templates, a session opened from the cloud or with the desktop app, recovering unsaved work, and importing an AAF, OMF, Audacity project or EDL.

## 2.48.3

A fix for the browser demos, from issue #67.

### Fixed

- A file opened in the Mix demo (`demo/index.html`) while the status still says "Loading the session media" now stays when the Round the Moon session comes in. Before, the session replaced the whole track list when it finished loading, so the early track was gone. The session's five tracks now come first and the tracks you opened follow, in the order you opened them. The status names the track that stayed. The same goes for files you drop on the page, sounds added from the Sounds tab and generated tracks. A track you removed while the session was loading does not come back.
- When a track was kept, loading the session is one more step in History: Undo goes back to your own tracks and Redo brings the session back. With nothing opened early, the session opens as before.
- In the Mix demo, a track brought back by Undo after you removed it returns to its place in the list. Before, it came back at the bottom with its old number.
- The Produce demo (`demos/produce/`) dropped a file opened while its session loaded in the same way. That file now stays on its own track below the session's tracks. The Repair demo (`demos/repair/`) switched back to its 1917 recording when that recording finished loading, even if you had opened your own file in the meantime. Your file now stays open.

## 2.48.2

A fix for the browser demos' WAV export, from issue #64.

### Fixed

- A 24-bit WAV exported from the Mix demo (`demo/index.html`) with an odd number of channels and an odd number of frames, such as mono with 44,101 frames, now ends with the zero pad byte the WAV format asks for, and its RIFF size counts that byte. The file was one byte short, which strict readers reject. The Repair and Produce demos (`demos/`) share the same writer and are fixed too.
- The app itself was not affected: its own WAV, AIFF, RF64 and broadcast WAV writers were checked and already write correct sizes.

## 2.48.1

A fix for the Android app's build.

### Fixed

- The Android app now builds with FFmpeg inside it, from FFmpeg 7.1.5-3, the first release with an Android build. 2.48.0's Android build stopped because the release it named had none. The desktop apps download the same FFmpeg as before.

## 2.48.0

Plug-in windows from issue #59. This release fixes its items 1 and 2; with items 3 and 4, fixed in 2.47.0, it closes the issue.

### Fixed

- A plug-in's own window now opens on the plug-in that plays the track. Its meters show the track's sound, and what you change there is heard at once while the track plays, not only after you press Done. This holds for effects on a track, instruments on a note clip and the instrument you play from the keyboard.
- What you change in a CLAP or VST3 plug-in's window while playback is stopped is kept when you press Done.
- Moving one of a plug-in's values in formwav while its own window is open no longer closes that window or loses what you changed there.
- When two tracks use the same plug-in with the same settings, its window now opens on the one you asked from, and what you change there is heard on that track only.
- The plug-in editor window no longer fails to open now and then on a display with no other program on it.
- DISTRHO's VST3 plug-ins no longer report an error in every audio block.

### Known issues

- While a plug-in's window opens during playback, or while it shows a dialog of its own, that plug-in is skipped for the moment: an effect's track plays without it and an instrument is silent. The rest of the mix plays on.
- An LV2 plug-in's window: a change it sends as a message, made while playback is stopped, may not be kept when you press Done. Start playback for a moment first.
- Checked on Linux with CLAP, VST3 and LV2 effects and instruments. macOS and Windows have been built for but not yet tried with this change.

## 2.47.0

Plug-in fixes from issue #59.

### Added

- Devices: a plug-in with no window of its own (Airwindows, for example) shows its parameters as knobs on its card. Turning one changes the sound on the playing track.
- Devices: when a plug-in's window cannot open, its card shows its parameters as knobs instead, and the reason it did not open is shown when you hover over the message.

### Fixed

- VST3 plug-ins whose window talks to their sound engine through messages, such as DISTRHO's, now open a working window. Before, the window could not reach the plug-in's processing.

### Known issues

- A plug-in's own window still runs beside the copy of the plug-in that plays the track, so its meters do not show the track's sound and what you change there is heard after you press Done or close the window. Use the knobs in Devices to hear changes while the track plays.

## 2.46.0

Plug-ins on Linux (a Discord report), and the Form suite's Android, provider, agent dock and menu work.

### Added

- **FormWav for Android** on Android 14 or newer (64-bit Arm): tablets, Samsung DeX, Chromebooks and phones. The same window and the same engine; a wide window with a mouse gets the desktop layout, a tablet touch-sized controls, a phone one column. Recording uses the device's microphone, and exports open Android's save sheet. Claude Code, Codex, OpenCode and Grok Build start in Termux when Termux has them; Preferences, Agents lists those it finds, or the two steps to set Termux up. Built with `setup/build_android`.
- **The agent's provider** in Preferences, Keys and Models: OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio or your own OpenAI-compatible address, each with its model (List models asks the provider) and key. Anthropic stays the default with the key and model you already set.
- **OpenCode and Ollama** in the agent dock. OpenCode opens connected to formwav; Ollama opens a chat with the model chosen for it, and when the program is not here the dock says where an Ollama server answers.
- **Window menu** before Help: Minimize, Maximize or restore, Close window.
- **Use the desktop's titlebar** on Linux, in Preferences, Workspace: the desktop's own bar, with formwav's menus in a row under it, from the next start.
- **Executable-stack helper** on Linux: a plug-in that needs an executable stack, which glibc 2.41 and later refuse, loads in a separate helper process that allows one, while formwav itself keeps the protection. On by default; Preferences, Plugins and Extensions turns it off.
- LV2 plug-ins that ask for a fixed or power-of-two block length (Vex among them) are offered it and run in whole blocks.

### Changed

- Grok is now called Grok Build in the dock and in Settings, Agents.

### Fixed

- Vital, Gridline Suite and Gridline Suite Mini failed on Linux with "GLIBCXX_3.4.31 not found" (or 3.4.32): the Linux app carried an older libstdc++ that was found before the system's. It no longer carries libstdc++ or libgcc_s, and the plug-in helpers get the system's library path.
- LV2 plug-ins with CV ports (the envelope follower and B.Shapr in their CV versions, ZLFO) were refused with "port N is of a kind formwav does not host". CV ports are now hosted at audio rate, and their inputs are set like controls.
- CLAP plug-ins that are a folder on Linux (Cardinal, ProM) were refused with "has no binary". The library inside the folder is found.
- Surge's VST3 failed with "cannot enable executable stack" on glibc 2.41 and later. It loads in the executable-stack helper; when the helper is off or fails, the plug-in list says why.
- formwav reads FormPortal's own setting for where apps are kept, through the same paths every Form app uses.

## 2.45.5

### Fixed

- Windows: FormWav could stop at "Starting FormWav" and, after 90 seconds, say its engine never said which address it serves on, with nothing from the engine (reported on X). The engine was one file that unpacked itself into the Temp folder at every start, which security software can hold. It is now a program and its folder, installed beside the app, so nothing is unpacked when FormWav starts.

### Improved

- When a start runs out of time and the engine printed nothing, the message now says whether the engine ever started: if its log has lines from this start, they are shown; if it has none, the message says the engine never started running and that security software can cause this.
