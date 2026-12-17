# Manual: Mixing and Effects

FormWav mixes with tracks, buses, VCAs and an output, each with a channel strip, plus live effects on tracks and offline effects that write new audio. The mix you hear is the mix you export.

## The Mixer tab

Open it in the editor (View > Mixer, or X). Each strip, from top to bottom:

| Control | What it does |
|---|---|
| Clip indicator | Lights when the channel reached 0 dBFS; click to reset |
| Pan | Position left to right; the pan law (0, -3, -4.5 or -6 dB in the centre) is set for the mixer |
| Trim | Input trim in dB, ahead of the inserts (tracks only) |
| Fader and meter | Level, with a scale from +12 to -60 dB |
| Mute, Solo | Solo with Alt-click solos it alone; Cmd or Ctrl-click makes it solo safe |
| Arm for recording | Shift-click arms it with the others; the monitor button hears the track's input while it records |
| Polarity | Inverts the polarity ahead of the inserts |

Strip kinds: **Track**, **Bus** (where a bus plays: the master, or another bus), **VCA** (a fader for a group of tracks, with no audio through it) and **Output**. The channel inspector beside the strips has Inserts, Sends, Routing and Automation. A send goes after the inserts and fader, or before the fader with Pre. Unmute every track and Unsolo every track are at the top. Float the mixer puts it in its own window. Mixer layout is also in Preferences, Interface.

## Automation

Each track has volume, pan, mute and trim lanes, plus lanes for effect values. The automation mode on each strip is **Off**, **Read** (plays the automation), or **Write**, **Touch**, **Latch** and **Trim** (record the fader while playing). The Track menu's automation items (Thin automation, Glide the volume across the selection and the rest) are in [[Manual-Editing]]. A MIDI controller moving a fader writes one undo step for the whole movement.

## Live effects

The browser's **Effects** tab holds the realtime effects in four groups:

| Group | Effects |
|---|---|
| EQ and filters | High-pass, low-pass, peak, low shelf, high shelf |
| Dynamics | Compressor, limiter, gate |
| Space and movement | Reverb, echo, chorus, flanger, phaser, tremolo |
| Repair | De-noise, de-hum, de-click, de-reverb, voice |

Drag one onto a track, or add it in the editor's **Devices** tab. FormWav's own studio processors (Band EQ, Channel Strip, Compressor, Gate/Expander, De-Esser, Maximizer, Room, Plate, Modulated Delay, Chorus, Flanger, Phaser, Drive, Bit Crusher, Pitch Shift, Gain, Dither and more) are offered there too. In Devices each effect has an on or bypass switch and its values; a compressor or gate can listen to another track or bus (a sidechain). Racks hold parallel chains with a mix. Save a track's effects as a device group to drop onto any track.

## Offline effects

The Clip tab and the inspector apply offline effects to the selected clip: the original stays, and the result becomes new media in its place. The catalogue has 157 offline effects in the groups EQ and filters, Dynamics, Space and movement, and Repair. Agents reach the same catalogue.

## Plug-ins

On macOS, Windows and Linux, FormWav finds the plug-ins installed on the computer (CLAP, VST3, LV2, LADSPA, and Audio Unit on macOS) and lists them under Plugins in the effect lists and in Instruments. Add folders in Preferences, Plugins and Extensions, Plug-in folders.

- **A plug-in on a track** plays through FormWav's native output and in exports. In a browser window it is passed by.
- **Open its own window** from its card in Devices: what you change there is heard at once while the track plays, and kept when you press Done.
- A plug-in with no window of its own, or whose window cannot open, shows its values as knobs on its card.
- A plug-in that crashes stops only its own job, never FormWav.

## Loudness and meters

Edit > Loudness... normalises the selected clips, or all, to a target using BS.1770 loudness. The output meter shows integrated loudness in LUFS. The editor's Spectrum tab shows the spectrum of what plays.

## Related

[[User-Manual]] · [[Manual-Repair]] · [[Manual-Sessions-and-Files]]
