# Manual: Sessions and Files

A FormWav project is a **session**: its tracks, clips, effects, mix and markers, saved as one `.fmw` file. The audio a session uses is kept in FormWav's media store on this computer. Nothing is uploaded unless you use Cloud… yourself.

## Home

Home opens at launch (Preferences, General, Home at launch) and from the FormWav name at the top left. It offers:

- **Demos**: the Mix, Repair and Produce demos, each opened as a new unsaved session with its recordings (also Help > Demos…, Mix demo, Repair demo, Produce demo).
- **Templates**: Podcast, Voice-over, Music, Audio repair, Dub and ADR, Sound design and Blank stereo, each with its tracks, buses and effects set up.
- **Recent sessions**, to open one again.

The Home side panel can be dragged to any width.

## The File menu

| Item | What it does |
|---|---|
| New session (Cmd or Ctrl N) | An empty session at this session's sample rate |
| New from template… | A new session from one of the templates above, or one you saved |
| Save (Cmd or Ctrl S) | Saves the session under the name in the name field. A `.fmw` you opened from a folder is saved to that file; give the session another name to keep it among Saved sessions instead. A `.fmw` dropped on the window or imported opens as a copy |
| Save as template… | Saves the tracks, buses, routing, effects and automation without the audio, to start new sessions from |
| Revert to saved | Opens the last saved version again, leaving the changes since |
| Open… (Cmd or Ctrl O) | Opens a saved session |
| Open the demo session | A sixteen-bar session made in code: drums, bass, pad and keys with a reverb bus |
| Cloud… | Open from or save to Google Drive or Dropbox (sign in once in Preferences, File Handling) |
| Import… | Adds any audio or video file, or opens a project from another editor |
| Export… (Cmd or Ctrl Shift E) | The export dialog, below |

**Autosave.** While a session has changes that are not saved, FormWav keeps its latest state. If the app closes without saving, the next start offers it back: Recover, Discard, or Cancel to be asked again later. FormWav keeps the open session every 30 seconds; Preferences, File Handling, Autosave shows its state.

## Importing

File > Import…, or drop files on the lanes or the browser's Media tab.

| You import | You get |
|---|---|
| WAV, AIFF, FLAC, MP3, M4A, OGG, Opus | Audio media, placed on a track |
| A video file | Its audio; the video can be shown in the Picture lane (View > Picture) |
| A MIDI file | Note clips on tracks |
| An `.omf` (or a zip of an `.omf` with its audio files) | Opens its timeline as the session |
| An `.aaf` | Opens its timeline as the session |
| An `.aup3`, or a zip holding an `.aup` together with its `_data` folder | Opens that project as a session |

The browser's Sounds tab searches a catalogue of royalty-free recordings (public domain, CC0 and CC BY); each import keeps its credit with the session.

## Exporting

File > Export… opens one dialog.

**What**

| Choice | Result |
|---|---|
| The mix, one stereo file | The whole mix |
| Stems, one file per track (zip) | One file per track |
| Multichannel, one channel per track (WAV or FLAC) | One file with a channel per track |
| The timeline as AAF / OMF / OpenTimelineIO | The arrangement with its audio, for other editors |
| 5.1 surround · Surround in the session's layout · Ambisonics, first order · Objects: an ADM BWF file | Spatial formats, using each track's position |
| Streaming preview | Adds a track that sounds like the encoded file (MP3, OGG or M4A) |

**Format:** WAV (32-bit float, 32, 24 or 16-bit), AIFF (24 or 16-bit), AIFF-C 32-bit float, FLAC (24 or 16-bit), MP3 (320 or 192 kbps), OGG Vorbis, M4A AAC 256 kbps. Only the 32-bit float formats keep samples above full scale; the others clip them. Dither is offered for the fixed-point formats.

**Range:** The whole session, The selected range, The loop, or From and to, in seconds.

**Loudness target:** None, Spotify (-14 LUFS), YouTube (-14 LUFS, turns loud mixes down only) or Apple Music (-16 LUFS).

The export is rendered by the same audio core that plays the session, so what you hear is what you get. Plug-ins on tracks are included.

Other ways out: Clip > Export clips as a file... saves the selected clips; Clip > Render track effects into clips and Edit > Consolidate print effects into audio.

## Related

[[User-Manual]] · [[Manual-Editing]] · [[Manual-Settings]]
