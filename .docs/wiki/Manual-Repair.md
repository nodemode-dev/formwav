# Manual: Repair

FormWav repairs recordings in three ways: repair effects applied to a whole clip or a range, a repair assistant that measures a clip and proposes a chain, and spectral repair, where you select a sound in a spectrogram and heal it. The original audio is always kept; a repair writes new media in its place, and Undo brings the old one back.

## Repair effects

In the browser's Effects tab, the **Repair** group has De-noise, De-hum, De-click, De-reverb and Voice. Use them live on a track, or as offline effects on the selected clip. In the Inspector, **Leak from** picks the overlapping clip that leaked into the selected one, so its bleed can be removed.

## The repair assistant

In the Clip tab (beside Split at the playhead and Normalize), two buttons work on the selected clip:

- **Check the recording** measures the recording and lists what it needs, in the Inspector.
- **Repair assistant** finds the clip's problems and proposes a repair chain, in the Inspector.

## Clip sound

Clip sound types a clip as dialogue, music, sound effects or ambience. Each type has its own tasks and presets (built in, or saved on this computer). Apply runs the ticked tasks as a chain, with loudness last, and can duck music under the session's dialogue clips by writing into their gain lines. All of it is one undo step.

## Spectral repair

1. Turn on View > Spectrograms. Each clip shows its spectrogram instead of its waveform. View > Spectrograms on a log scale spreads the low frequencies out.
2. Pick the selection shape: View > Spectral select: box, Spectral select: lasso or Spectral select: paint.
3. Draw around the unwanted sound (a cough, a bird, a click, a phone ring).
4. Choose **Edit > Heal selection** (Alt Shift H), or the Heal button. Nothing is repaired until you do; painting a selection only selects.

Heal fills the selected time and frequencies from the sound around them. Repeat on more selections as needed; each heal is one undo step.

## Speech tools

The editor's **Transcript** tab has **Transcribe session**: transcribe the session with a local model (install it in Preferences, Models on this computer), then edit its audio by editing the text. Select words and use **Delete selected words** or **Move to cursor**; **Remove filler words** offers Cut them out, Silence them in place or Hide them in the transcript only. Double-click a word to correct its text (the audio is untouched). **Share as video** makes a captioned video in Square 1:1, Portrait 9:16 or Landscape 16:9. Speech detection marks the regions where someone speaks. The Labels tab lists markers and regions as labels.

## Related

[[User-Manual]] · [[Manual-Mixing-and-Effects]] · [[Manual-Agents-and-AI]]
