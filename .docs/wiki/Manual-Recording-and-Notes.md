# Manual: Recording and Notes

## Recording audio

1. Arm a track: its strip's Arm for recording button, or right-click its name and choose Arm for recording. Shift-click arms several.
2. Pick the input in the track's inputs (each track keeps its own); Preferences, Audio and Devices sets the Recording input used when none is chosen.
3. Press Record in the transport, or Transport > Record. Press Stop to end the take.

Each take lands on the armed track. Takes recorded over the same span stack on one clip; the clip's takes can be comped by range. Preferences, Recording sets Recording latency, Pre-roll and Post-roll. The monitor button on a strip plays the input while it records. In the desktop app, Preferences, Audio and Devices, Output picks the Browser or a device of this computer, and native interfaces appear as inputs.

When the input a track is set to is not connected, Record names it and does not start: connect it or choose another. An input that is unplugged during a take ends the take, and what was recorded until then is kept. A take that could not be stored, on a full disk for example, is held: FormWav asks whether to put it in the session, save it as a WAV file or discard it, and after Cancel the Record button brings the question back.

## The recording room

With Settings > Devices on this network… on, phones and other computers on the same network can be paired with a six-digit code. The **Room** button opens the Recording room: guests appear as they join, **Start take** begins a take and **Stop take** ends it. Each guest records its own microphone and sends the take, which lands on a track of its own, lined up in time. A guest link through your own `cloudflared` lets guests join from anywhere.

## Note clips

Draw one with the **Note clip** tool, or Event > New note clip. It opens in the **Notes** tab (the note editor):

- Draw, select and move notes; Ctrl or Cmd with the wheel changes row height, the wheel scrolls pitch.
- **Fold** shows only the rows that hold notes; **Ghosts** outlines other note clips for reference; **Note names** labels every key.
- **Scale** darkens the rows outside a scale; Session key follows the key set for the session.
- **Quantize** with strength, swing and ends; Q quantizes again as last set.
- **Event list** shows the notes as a list of values.
- **Step input**: play notes on a MIDI keyboard or the computer keys (A W S E D F T G Y H U J K; Z and X change the octave).
- Save this note clip as a Standard MIDI File.

### The Event menu

New note clip, Quantize… (Q), Change velocity…, Change duration…, Transpose…, Select all notes (Cmd A), Remove duplicate notes, Split notes to a new track…, Name chords as markers, Tempo ramp across the selection…, Scale the tempo across the selection…, Stretch the selection's tempo…, Edit lyric (Cmd E), Edit pronunciation (Alt Cmd E), Move lyrics forward (Alt ]), Move lyrics backward (Alt [), Sing this clip, Singer…, New singer from a recording…, Event list, and the syllable a note without a lyric sings.

## Instruments, Synth, Pads and Beats

- The browser's **Instruments** tab lists FormWav's instruments (synth, FM, wavetable, a multi-zone sampler, SoundFonts and SFZ) and installed plug-in instruments. A note clip plays through its track's instrument.
- The **Synth** tab sets the built-in synth; any MIDI keyboard you plug in plays it too.
- The **Pads** tab plays notes by holding a pad: across picks the note in C minor pentatonic, up plays it harder.
- The **Beats** tab is a step sequencer: rows, velocity and swing per step. Put the pattern at the playhead as a note clip on the Beats track; keep patterns in the session.

## Singing

A note clip with lyrics can be sung by a local singing model (install it in Preferences, Models on this computer). Type a syllable per note (Edit lyric, or paste a whole line), correct a pronunciation in ARPAbet, choose a stock Singer…, or make a New singer from a recording… of your own voice, which asks you to confirm you have the right to use it.

## MIDI

Settings > MIDI… lists MIDI inputs and outputs. MIDI learn maps a controller to a control. Preferences, Recording, Quantize takes can quantize MIDI takes as they are recorded.

## Related

[[User-Manual]] · [[Manual-Editing]] · [[Manual-Settings]]
