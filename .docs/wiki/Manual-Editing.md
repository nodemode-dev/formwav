# Manual: Editing

Every edit in FormWav is one undo step. Edit > Undo (Cmd or Ctrl Z) and Redo (Cmd or Ctrl Shift Z) work for edits made by you, by the in-app agent and by outside agents alike; the History tab in the editor lists them with who made each.

## The arrangement's tool tray

| Control | What it does |
|---|---|
| Add a track | A new empty track, to record into or to fill from the browser |
| Select | Select, move and trim clips; drag in a clip's upper half to select a range |
| Split | Click a clip where it should split |
| Fade | Drag in from a clip's start or end to fade it in or out |
| Note clip | Drag along a track to draw an empty note clip over the beats you cross (a click draws one bar); it opens in the note editor |
| Zoom | Click to zoom in there, Alt-click to zoom out, drag across a span to fill the view with it |
| Zoom out, Zoom in, Fit | Zoom out (`-`), zoom in (`=`), fit the whole session in view |
| Follow | Keep the playhead in view while playing |
| Start, End, Length | The selection's start, end and length in the main counter's timebase; the playhead when nothing is selected |

Right-click a track's name for Rename..., Mute, Solo, Arm for recording, Duplicate track, Insert track above, Delete track, Move up and Move down.

## Edit modes

In the Edit menu, three switches change how moves behave:

- **Shuffle: later clips close the gap** (H)
- **Spot: type a clip's exact start** (T)
- **Snap to the grid** (G). The grid follows the footer's Snap setting; View > Bars and beats on the ruler shows musical time.

## The Edit menu

| Item | Key | What it does |
|---|---|---|
| Undo, Redo | Cmd or Ctrl Z, Cmd or Ctrl Shift Z | Step back or forward |
| Duplicate | Cmd D | Copy the selected clips or range right after themselves |
| Repeat... | Alt R | Copy the selection end to end a number of times |
| Paste special: merge notes | | Add the copied note clip's notes into the note clip under the playhead |
| Paste special: repeat to fill selection | | Lay the copied clips end to end across the range |
| Shift... | Alt H | Move the selected clips later or earlier by an amount |
| Insert silence | | Open the range's length of silence at its start on its track |
| Trim to selection | Alt T | Keep only what lies inside the range |
| Trim start to playhead, Trim end to playhead | | Cut the selected clips back to the playhead |
| Trim to file edges | | Open the selected clips out to their whole files |
| Trim to fill selection | | Stretch the clips in the range out to the range |
| Separate on the grid | | Split at every grid line |
| Heal separation | | Join split clips back into one |
| Heal selection | Alt Shift H | Repair the sound selected in a spectrogram · see [[Manual-Repair]] |
| Consolidate | Alt Shift 3 | Render what plays in the range into one clip |
| Strip silence... | | Remove silent stretches with a threshold, minimum length and pads |
| Insert time on every track, Cut time from every track | | Open or remove time across the whole session, moving markers, regions, the loop and automation (the tracks', the master's and the VCAs') and the time track; the picture stays where it is |
| Loudness... | | Normalise the selected or all clips to a loudness target |

## The Track menu

| Item | What it does |
|---|---|
| New track | An empty stereo track at the bottom |
| Duplicate (Alt Shift D) | A copy of the track right below it, with clips, effects, automation, sends and routing |
| Move up, Move down | Move the track in the lanes and the mixer |
| Hide, Show hidden tracks | Hide a track (it still plays), or show them all again |
| Commit (Alt Shift C), Commit selected tracks | Render a track through its fader and effects onto a new track, and make the original inactive and hidden |
| Group selected tracks..., Ungroup | Link tracks so faders, mutes, solos and edits move together |
| Thin automation | Remove automation points the lines can do without (within 0.5 dB) |
| Glide the volume across the selection, Write the volume across the selection | Volume automation over the range |
| Volume automation to clip gain, Clip gain to volume automation | Move volume between the track's lane and the clips' gain lines |
| Comments... | Notes kept with the track, shown when the pointer rests on its name |

## The Clip menu

| Item | What it does |
|---|---|
| Mute or unmute | Silence the selected clips, keeping them in place |
| Edit lock, Time lock | Protect clips from edits, or from moving in time |
| Rename... | A name for the selected clip alone |
| Export clips as a file..., Import a clips file... | Save clips with their audio as a `.fwclips` file, and bring one in at the playhead |
| Bypass clip gain, Copy clip gain, Paste clip gain, Render clip gain | Work with a clip's gain and gain line |
| Render track effects into clips | Print the tracks' live effects into the clips as new audio, and bypass the effects |
| Space clips... | Set the selected clips one after another, a gap apart |
| Snap to previous, Snap to next | Butt clips against their neighbours |
| Nudge earlier (`,`), Nudge later (`.`) | Move by the nudge value |
| Line up by sound | Move the recordings on the other tracks to where their sound matches the selected clip's track · see below |
| Create fades... (Cmd F), Delete fades | Fades and crossfades where the range crosses clip edges |
| Fade in to playhead, Fade out from playhead | Fades that end or start at the playhead |

Fades have five shapes: linear, equal-power, S-curve, exponential and logarithmic.

## Line up recordings by their sound

For one event recorded by several devices: put each recorder's files on a track of its own, in any order and anywhere in the session.

1. Select a clip on the track the others should match (the best recording, usually). To line up only some clips, select those too.
2. Press **Line up other tracks' takes to this one** in the Clip tab, or choose Clip > Line up by sound.
3. The Clip tab shows how far it has come; **Cancel** stops it and changes nothing.

Every clip is matched by itself, so a recorder that stopped and started again may have several clips on its track. The list under the button says for each one how far it moved. A clip with no clear match, a locked clip and a note clip stay where they are and are listed with the reason.

**Check by ear** in a row means the match may be the wrong place: it is under 65 %, or was found by loudness only, through another clip, or in sound that repeats. Such a clip is left where it is, and its row says how far away it may belong: listen, and move it yourself if that is right.

**Correct clock drift** (on at first) deals with a recorder whose clock ran a little fast or slow, so that it matches at the start and slides away by the end. The list shows its error in ppm (parts per million: 40 ppm is 48 ms over 20 minutes), measured on recordings that share at least two minutes, and the take is resampled into new media that stays in line. The original file is kept. A clip with warp markers or a pitch change is moved but not resampled.

When a take began more than a second before the session's start, the whole session moves later to make room for it. Everything is one undo step.

## The View menu (editing parts)

Zoom to selection, Zoom presets (keys 1 to 5 recall, Shift stores), Big counter, Renderer, Counters and rulers..., Commands Focus and Keyboard shortcuts (`?`). Layouts at the bottom of the menu switch the panel arrangement.

**Commands Focus** turns single keys into editing commands while it is on: A and S trim the start or end to the playhead, D and G fade in or out to the playhead, F creates fades, B separates at the playhead, P and ; move the range up or down a track, and L and ' move the playhead to the previous or next clip edge.

## Markers and memory locations (Transport menu)

Add memory location (Enter) puts a numbered marker at the playhead, also while playing. Previous memory location, Next memory location and Memory locations move between them. Tab to transients makes Tab stop at each transient as well as at clip edges.

## Related

[[User-Manual]] · [[Manual-Shortcuts]] · [[Manual-Mixing-and-Effects]]
