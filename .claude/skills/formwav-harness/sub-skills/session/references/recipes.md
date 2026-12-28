# Session recipes

Each recipe assumes `formwav_status` answered and `formwav_open_session_tools` listed tools. Ids below are examples: read the real ones from `get_session` and `formwav_list_commands` first.

## Podcast assembly

1. `formwav_import_audio` for each recording (media ids back).
2. `formwav_open_session_call` `generate_*` or the window's import places media on tracks; or ask the person to drag them in.
3. `get_transcript` on the main clip, then `remove_fillers` and `delete_words` for the cuts the person approves.
4. `set_track_effects` with the cleanup chain, `set_track_gain` to balance.
5. `formwav_list_commands` text "loudness" and run the loudness command the person picks.

## Several recorders of one event

1. `get_session` for the ids: each recorder's files on a track of its own, anywhere in the session.
2. `formwav_run_command` `clip.line-up-by-sound` with `{"clip": "[a clip id on the track the others match]"}`; add `"clips": ["[id]"]` to move only those, or `"drift": false` to leave the recorders' clocks alone. It answers when it is done (a long session takes minutes) with each clip's `movedSeconds`, `confidence` and `clockPpm`; a clip with `linedUp: false` stayed where it was, with the reason, and `checkByEar: true` marks a match that may be the wrong place (the same sound played twice, say): that clip is not moved either, and `mayBelongSeconds` says how far it would go.
3. Tell the person which clips stayed and which to check by ear. It is one undo step; `clip.stop-lining-up` cancels it while it listens.

## Music arrangement pass

1. `get_session` for tracks and tempo.
2. `formwav_run_commands` with `track.new-track` for each new part, then `rename_track` per track (`formwav_open_session_call`).
3. `generate_music` (placed on a track by the window) or `formwav_generate_music` for media to import.
4. `add_marker` at each section, `set_loop` on the chorus to audition.

## MIDI notes

1. `formwav_list_commands` group "Event" for the note operations (quantize, velocity, duration, split notes to a track).
2. `formwav_describe_command` before each: quantize takes a note value and strength.
3. Run them as one batch, then `get_session` to read the clip's note count.

Arpeggio and expression (v2.35.0): a note track's MIDI effects are `set-track-midi-fx` with the whole list in order; `{"kind": "arpeggio", "mode": "up" | "down" | "updown" | "order" | "random", "beats": 0.25, "octaves": 1, "gate": 80}` plays the held notes in turn on a grid of `beats` (0.25 is a sixteenth), over 1 to 4 octaves, each step `gate` percent long. The clip keeps the notes as played, and the effects only change what renders, so re-render the clip after changing them (the window does it). A note clip's `controllers` carry the performance: controller 64 is the sustain pedal (held at 64 and over: a note let go while it is down sounds until it comes up), controller 1 the mod wheel (vibrato), `bend` the bend wheel (8192 either way is 2 semitones). They are recorded with a MIDI take and heard when the clip renders, through the built-in, subtractive and sampler instruments.

External MIDI and learned controllers (v2.36.0): `set-track-instrument` with `{"kind": "external", "device": "[a MIDI output's name]", "channel": 0}` (channels 0 to 15) makes a note track play its clips on that device while the session plays, its own audio left silent; the person picks the device in the window, so read the name from `get_session_state` rather than guessing one. `set-midi-map` takes the whole list of learned controllers, each `{"channel", "controller", "target"}` with the target `{"kind": "track-gain" | "track-pan" | "track-mute" | "track-solo", "trackId"}`, `{"kind": "master-gain"}` or `{"kind": "instrument", "trackId", "param"}` (a subtractive or drum synth value's id); read the current list from the session first and send it back with the change, or the others go. Clock out and clock follow are the person's own choice in Settings > MIDI and are not commands.

Sidechains and plug-in instruments (v2.37.0): a compressor or gate on a track's or a bus's effects may carry `"key": "[a track's or a bus's id]"`; its gain then follows that track or bus (after its effects, before its fader) instead of its own signal, so a bass ducks under the kick with `set-track-fx` on the bass whose compressor has `"key": "[the kick track's id]"`. Send the whole effect list, the other effects unchanged. A muted key track still keys; a key on a muted bus takes no gain off; a clip's own effects and the master take no key. A plug-in instrument is `set-track-instrument` with `{"kind": "plugin", "id": "plugin:[clap|vst3|lv2]:[path or URI]", "name"}` from `GET /api/midi/instruments` (each with its format and whether its own window opens here); its sound from that window is the person's to set (Edit in the window) and rides as `state`, so keep a `state` already there when you resend the instrument.

FM, wavetable and a sampler of many zones (v2.38.0): `set-track-instrument` takes `{"kind": "fm"}` or `{"kind": "wavetable"}` with `values` in the order `GET /api/midi/instrument-params?kind=fm` (or `wavetable`) lists them, as for `subtractive`; the wavetable's `table` is a whole index into Basic, Pulse, Bright and Vocal. A sampler may carry `zones` instead of one sample: `{"kind": "sampler", "media": "", "root": 60, "zones": [{"media", "root", "tune", "lo", "hi", "velLo", "velHi", "loopStart", "loopEnd", "loopMode", "gainDb", "name"}], "attack", "release", "name"}`, where every zone whose key and velocity ranges hold a note plays it (loopMode 0 none, 1 always, 3 while held). A SoundFont or SFZ becomes zones through `POST /api/midi/soundfont?preset=[index]` (the file's bytes) or `POST /api/midi/sfz/samples` then `POST /api/midi/sfz` (`{text, name, media}`, the samples imported first); send the zones they return unchanged. Resending the sampler without its `zones` drops them, so read the track's instrument first and keep them.

Plug-ins beyond CLAP, and what a keyboard plays (v2.39.0): a track insert may be any `plugin:clap:`, `plugin:vst3:`, `plugin:lv2:` or `plugin:au:` id from `list_effects` (`{"kind": "plugin", "name", "values", "state"}` in `set-track-fx`); it plays in native output and exports, in a helper process for all but CLAP. A zone a SoundFont or SFZ brings may also carry `offset`, `attack`, `hold`, `decay`, `sustain`, `release`, `cutoff`, `resonance`, `velCutoff`, `velTrack`, `keyTrack`, `randLo`, `randHi`, `seqLength`, `seqPosition`, `group` and `offBy`; send them back unchanged. A plug-in instrument (VST3, CLAP, LV2, AU) and a Sampler track are now heard live when their track is armed, and a plug-in instrument's clip renders with its bend and mod wheel. The plug-in's own window (Edit) opens for CLAP and VST3, and for LV2 where `GET /api/midi/instruments` says `editor`; the sound set there is the person's and rides as `state`.

Lyrics on a note clip (v2.19.6): `apply_document_commands` with `set-note-lyrics` (trackId, clipId, from: the index of the first note in the clip's notes, text: the whole line; one syllable lands on each note in time order, a hyphen splits a word where typed, "-" alone holds the syllable before), `shift-lyrics` (from, by 1 or -1) to fix a line that landed one note off, and `set-sing-syllable` ("da", the default, or "la") for what notes without a lyric sing. Lyrics do not re-render the clip; read them back from `get_session_state`. A note's pronunciation (v2.19.7): `set-note-phonemes` (trackId, clipId, index into the clip's notes, phonemes as ARPAbet with stress digits on vowels, such as ["T", "W", "IH1", "NG"], or null for the lyric's own); the engine gives a word's own with `POST /api/midi/phonemes` {"words": [...]} (source dictionary, derived or guess: correct a guess by hand). Singing (v2.19.8): SoulX-Singer on this machine, installed with `POST /api/providers/local-speech/soulx-singer/install` (2.82 GB, about two minutes; `GET /api/midi/singers` says when it is ready and lists the stock singers, vocalset_f1 a soprano and vocalset_m1 a baritone); `POST /api/midi/sing` {notes: [{start, length (seconds), pitch, phonemes or lyric}], singer, rate, name} answers new media and where its first sample belongs; it takes minutes on a CPU (about 100 s a phrase on two cores), phrases already sung come from a cache, so sing again after an edit rather than starting over. Import the media and place it at `start`. In the window (v2.19.9) it is simpler: select the note clip and run the Event menu's Sing this clip (`formwav_list_commands` group Event); the sung track appears under the note clip, and an edit to the clip sings it again by itself. The singer is the session's (Singer…; `set-singer`). A person's own voice as a singer needs their permission: never confirm it on their behalf; New singer from a recording asks the person in the window, and `POST /api/midi/singers` refuses without `permission: true`.

## Surround placement

1. `formwav_list_commands` text "surround" for the format and fold-down commands.
2. Set the master format first, then each track's placement.
3. `formwav_render_session` with `what` surround51 or adm after the person saves.

## A plug-in live on a track (v2.18.5)

1. `formwav_list_effects` with query "CLAP" (or the window's `list_effects`) for the installed CLAP plug-ins: each is named `plugin:clap:[path]`.
2. `get_session` for the track's chain as it is, then `set_track_effects` with that chain plus `{ "kind": "plugin", "name": "plugin:clap:[path]", "values": { "p[id]": value } }`. Pass a plug-in already in the chain back unchanged, or its saved state goes.
3. Say where it is heard: native output (Settings) and every export, every track lined up for its delay, the fader after it. The browser's engine plays the track without it. Only CLAP plays live; a VST3 or LV2 plug-in is rendered onto the clip with `formwav_apply_effect` instead.
4. To check it, `formwav_render_session` and measure: an insert that could not load fails the render with its reason.
5. A plug-in's own editor (v2.18.6, CLAP on Linux) is the person's: its row's Edit opens the window and Done or closing it keeps the state on the insert. Do not try to drive the window; set values with `values` instead. VST3 and LV2 editors, and windows on macOS and Windows, do not open yet.

## A VST3 instrument on a note track (v2.18.6)

VST3 instruments are listed beside CLAP ones (the window's instrument choice, `/api/midi/instruments`): pick one as the note track's instrument and its clips render through it, notes placed to the sample.

## A batch failed

`formwav_run_commands` returns `ok: false` and one result per command; the failing one says why ("There is no command ...; list_commands gives the ids"). Everything before it was taken back, so fix that one command and send the whole batch again. Do not re-send the commands that succeeded on their own.
