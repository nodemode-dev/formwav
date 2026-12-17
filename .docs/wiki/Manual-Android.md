# Manual: Android and Touch

FormWav for Android runs on Android 14 or newer with a 64-bit Arm processor: tablets, Samsung DeX, Chromebooks and phones. It is the same window and engine as the desktop app, running inside the app; nothing is sent to a server. Install the `formwav-<version>-android-arm64.apk` from the release when one is offered (the Android build is experimental).

## Layouts

FormWav picks its layout from the screen and what is plugged in:

| Device | Layout |
|---|---|
| A wide window (1024dp or more) with a mouse or touchpad, such as DeX or a Chromebook | The desktop layout, unchanged |
| A tablet (600dp or wider) used by touch | The desktop layout with buttons and menu items sized for a finger |
| A phone | One column: the timeline alone, with the browser and the inspector left out; the row of menus scrolls sideways |

Every command stays reachable from the menu row and from Search commands.

## Recording

Recording uses the device's microphone; Android asks for permission the first time. A phone can also be paired with a desktop FormWav as a guest microphone in the recording room · see [[Manual-Recording-and-Notes]].

## Opening and saving

- Open audio, video and sessions through the file chooser that File > Open… and File > Import… show.
- Every save and export on Android goes through Android's save sheet (`ACTION_CREATE_DOCUMENT`): you choose the folder and the name, so files land where you can find them, never only inside the app.
- The app's own sessions and media are kept in its private storage.

## What is different on Android

| Feature | On Android |
|---|---|
| Plug-ins (CLAP, VST3, LV2, LADSPA, AU) | Not available; FormWav's own effects and instruments work, and the plug-in lists say so |
| Terminal tabs in the dock | Not available. Claude Code, Codex, OpenCode and Grok Build start in **Termux** when Termux has them; Preferences, Agents, Agents in Termux lists what it finds, or the two steps to set Termux up |
| The Agent column | Works with any provider; reach Ollama by its address |
| Speech detection | Not available on Android |
| FFmpeg-based import and export | Included in the app |

## Related

[[User-Manual]] · [[Android]] (for developers)
