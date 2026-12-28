"""Note tracks' engine side (AU-37, PT-14): a Standard MIDI File read into notes (services/midi.py) and the notes
rendered by the built-in instrument (the core's synth) into media the mixer plays like any audio. The notes stay the
clip's truth in the document; after an edit they are rendered again through /api/midi/render.
"""

from __future__ import annotations

import asyncio
from urllib.parse import unquote

import numpy as np
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ..services import media, midi
from ..services.aup_project import _wav_bytes

router = APIRouter(prefix="/api/midi", tags=["midi"])

WAVES = ("sine", "triangle", "saw", "square")


class Note(BaseModel):
    start: float = Field(ge=0)
    length: float = Field(ge=0)
    pitch: int = Field(ge=0, le=127)
    velocity: int = Field(ge=1, le=127)


class Patch(BaseModel):
    wave: str = "triangle"
    attack: float = Field(0.005, ge=0, le=10)
    decay: float = Field(0.15, ge=0, le=10)
    sustain: float = Field(0.7, ge=0, le=1)
    release: float = Field(0.2, ge=0, le=10)
    gain: float = Field(0.25, ge=0, le=2)
    cutoff: float = Field(0.0, ge=0, le=96000)
    resonance: float = Field(0.707, ge=0.3, le=24)


class Zone(BaseModel):
    """v2.38.0: one sample of the multi-sample sampler and the keys and velocities it plays for, re-pitched from its
    root (and a tuning in cents), looped between `loopStart` and `loopEnd` (samples of the media) when `loopMode` is 1
    (to the end of the sound) or 3 (while the key is held)."""

    media: str
    root: int = Field(60, ge=0, le=127)
    tune: float = Field(0.0, ge=-1200, le=1200)
    lo: int = Field(0, ge=0, le=127)
    hi: int = Field(127, ge=0, le=127)
    velLo: int = Field(1, ge=0, le=127)
    velHi: int = Field(127, ge=0, le=127)
    loopStart: int = Field(0, ge=0)
    loopEnd: int = Field(0, ge=0)
    loopMode: int = Field(0, ge=0, le=3)
    gainDb: float = Field(0.0, ge=-96, le=24)
    # v2.39.0: where the note starts in the sample, the zone's own volume envelope (attack below 0 for none: the
    # sampler's attack and release), a low-pass (cutoff 0 for none) that falls velCutoff cents at velocity 0, how far
    # the level follows velocity, cents per key, a random range and a round robin to pick among layers, and a choke
    # (a note on a zone of `group` ends the voices whose `offBy` is that group)
    offset: int = Field(0, ge=0)
    attack: float = Field(-1.0, ge=-1, le=100)
    hold: float = Field(0.0, ge=0, le=100)
    decay: float = Field(0.0, ge=0, le=100)
    sustain: float = Field(1.0, ge=0, le=1)
    release: float = Field(-1.0, ge=-1, le=100)
    cutoff: float = Field(0.0, ge=0, le=100000)
    resonance: float = Field(0.0, ge=0, le=40)
    velCutoff: float = Field(0.0, ge=-12000, le=12000)
    velTrack: float = Field(1.0, ge=0, le=1)
    keyTrack: float = Field(100.0, ge=-1200, le=1200)
    randLo: float = Field(0.0, ge=0, le=1)
    randHi: float = Field(1.0, ge=0, le=1)
    seqLength: int = Field(1, ge=1, le=128)
    seqPosition: int = Field(1, ge=1, le=128)
    group: int = Field(0, ge=0)
    offBy: int = Field(0, ge=0)

    def values(self) -> list[float]:
        """The core's values for the zone, in `multisample::FIELDS` order."""
        return [
            float(v)
            for v in (
                self.root, self.tune, min(self.lo, self.hi), max(self.lo, self.hi), min(self.velLo, self.velHi),
                max(self.velLo, self.velHi), self.loopStart, self.loopEnd, self.loopMode, 10 ** (self.gainDb / 20),
                self.offset, self.attack, self.hold, self.decay, self.sustain, self.release, self.cutoff,
                self.resonance, self.velCutoff, self.velTrack, self.keyTrack, self.randLo, self.randHi,
                self.seqLength, self.seqPosition, self.group, self.offBy,
            )
        ]


class Sampler(BaseModel):
    """PT-15: a session media played as the instrument, re-pitched from its root note; v2.38.0: or zones of several
    samples (key zones, velocity layers, loops), with an attack and release, as a SoundFont or an SFZ loads."""

    media: str = ""
    root: int = Field(60, ge=0, le=127)
    zones: list[Zone] = Field(default_factory=list, max_length=2048)
    attack: float = Field(0.002, ge=0, le=10)
    release: float = Field(0.3, ge=0, le=20)


class CoreInstrument(BaseModel):
    """S14: the subtractive or drum synth and its values in the core's order (engine/instruments.ts)."""

    kind: str
    values: list[float] = []


class RenderRequest(BaseModel):
    notes: list[Note]
    rate: int = Field(48000, ge=8000, le=192000)
    patch: Patch = Patch()
    name: str = "notes"
    sampler: Sampler | None = None
    # PT-15, S17: a CLAP or VST3 instrument from the plugin folder (plugin:<format>:<path>, as /api/midi/instruments lists them)
    plugin: str | None = None
    # the CLAP instrument's saved state (base64), the sound set in its own editor
    pluginState: str | None = Field(None, max_length=16_000_000)
    # S7: the rendering lasts at least this long (seconds), silent after its notes; with no notes, an empty note clip
    length: float = Field(0.0, ge=0, le=3600)
    instrument: CoreInstrument | None = None
    # P1: a performance's pitch bend (semitones) and mod wheel (0 to 1) as [seconds, value] changes, each held until the
    # next; the built-in synth, the subtractive synth and the sampler follow them
    bend: list[tuple[float, float]] = Field(default_factory=list, max_length=200000)
    modulation: list[tuple[float, float]] = Field(default_factory=list, max_length=200000)


@router.get("/devices")
def midi_devices() -> dict:
    """AU-37: the MIDI inputs the engine can read (for the desktop app, whose WebView has no Web MIDI), and the reason
    when there are none."""
    from ..services import midi_live

    return midi_live.devices()


@router.get("/stream")
async def midi_stream(device: str, request: Request):
    """AU-37: the device's messages as server-sent events; the device is opened first, so a missing one is answered
    with 404 (or 503 when MIDI itself fails) rather than an empty stream."""
    from fastapi.responses import StreamingResponse

    from ..services import midi_live

    try:
        poll, close = midi_live.open_reader(device)
    except LookupError as err:
        raise HTTPException(404, str(err)) from err
    except RuntimeError as err:
        raise HTTPException(503, f"MIDI: {err}") from err
    return StreamingResponse(
        midi_live.events(poll, close, request.is_disconnected),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class Words(BaseModel):
    words: list[str] = Field(default_factory=list, max_length=2000)


@router.post("/phonemes")
def lyric_phonemes(body: Words) -> dict:
    """L2: each lyric word's ARPAbet phonemes and where they came from (dictionary, derived or guess)."""
    from ..services import g2p

    return {"words": g2p.pronounce_all(body.words)}


class SungNote(BaseModel):
    start: float
    length: float
    pitch: int = Field(ge=0, le=127)
    lyric: str | None = None
    phonemes: list[str] | None = None


class Sing(BaseModel):
    notes: list[SungNote] = Field(max_length=4000)
    singer: str = "vocalset_f1"
    rate: int | None = None
    name: str = "Singing"


@router.get("/singers")
def lyric_singers() -> dict:
    """L4: the stock singers and whether SoulX-Singer is installed."""
    from ..services import singing

    return {"singers": singing.singers(), "engine": singing.status()}


class NewSinger(BaseModel):
    media_id: str
    name: str
    permission: bool = False
    offset: float = 0.0
    duration: float | None = None


@router.post("/singers", status_code=201)
def lyric_new_singer(body: NewSinger) -> dict:
    """L4c: a singer from a person's own recording, made only when their permission is confirmed."""
    from ..services import singing
    from ..services.providers import ProviderError

    try:
        return singing.make_singer(body.media_id, body.name, body.permission, body.offset, body.duration)
    except ProviderError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err


@router.post("/sing", status_code=201)
def lyric_sing(body: Sing) -> dict:
    """L4: notes sung by SoulX-Singer as new media, phrase by phrase, unchanged phrases from the cache."""
    from ..services import singing
    from ..services.providers import ProviderError

    try:
        return singing.sing([n.model_dump() for n in body.notes], body.singer, body.rate, body.name[:80])
    except ProviderError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err


@router.post("/test")
def midi_test(payload: dict) -> dict:
    """AU-37 tests only: a message for the test keyboard, present when the engine runs with FORMWAV_MIDI_TEST=1."""
    from ..services import midi_live

    if not midi_live.testing():
        raise HTTPException(404, "not found")
    midi_live.send_test(list(payload.get("data") or []))
    return {"queued": True}


@router.get("/outputs")
def midi_outputs() -> dict:
    """P2: the MIDI outputs the engine can write (for the desktop app, whose WebView has no Web MIDI), and the reason
    when there are none."""
    from ..services import midi_live

    return midi_live.outputs()


class MidiOut(BaseModel):
    device: str = Field(min_length=1, max_length=300)
    # each [delay in ms from now, [status, data1?, data2?]]
    messages: list[tuple[float, list[int]]] = Field(default_factory=list, max_length=20000)
    clear: bool = False


@router.post("/out")
def midi_out(body: MidiOut) -> dict:
    """P2: messages for a MIDI output, each sent by the core when its delay has passed (the page schedules a little
    ahead); `clear` drops what still waits first, as a stop or a seek needs."""
    from ..services import midi_live

    try:
        return {"queued": midi_live.send(body.device, body.messages, body.clear)}
    except LookupError as err:
        raise HTTPException(404, str(err)) from err
    except RuntimeError as err:
        raise HTTPException(503, f"MIDI: {err}") from err


@router.get("/test/out")
def midi_test_out() -> list:
    """P2 tests only: what was sent to the test output, present when the engine runs with FORMWAV_MIDI_TEST=1."""
    from ..services import midi_live

    if not midi_live.testing():
        raise HTTPException(404, "not found")
    return midi_live.test_sent()


@router.post("/soundfont")
async def load_soundfont(request: Request, preset: int | None = None) -> dict:
    """v2.38.0: an SF2 file (the body) as the sampler's zones: its presets listed, and preset `preset` (its index in the
    file; the first by bank and program when absent) resolved, each sample it plays imported as media."""
    from ..services import soundfont

    data = await request.body()
    label = unquote(request.headers.get("x-filename", "SoundFont.sf2")).rsplit("/", 1)[-1].rsplit(".", 1)[0][:80] or "SoundFont"
    try:
        return await asyncio.to_thread(soundfont.load_sf2, data, preset, label)
    except soundfont.SoundFontError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    except media.MediaError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err


class SfzText(BaseModel):
    text: str = Field(max_length=4_000_000)
    name: str = Field("SFZ", max_length=120)
    media: dict[str, str] = Field(default_factory=dict)


@router.post("/sfz/samples")
def sfz_samples(body: SfzText) -> dict:
    """v2.38.0: the sample paths an SFZ names, for the page to import before it loads the SFZ."""
    from ..services import soundfont

    return {"samples": soundfont.sfz_samples(body.text)}


@router.post("/sfz")
def load_sfz(body: SfzText) -> dict:
    """v2.38.0: an SFZ's regions as the sampler's zones, its samples the media ids given by path."""
    from ..services import soundfont

    try:
        return soundfont.load_sfz(body.text, body.media, body.name)
    except soundfont.SoundFontError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err


@router.get("/instruments")
def list_instruments() -> list[dict]:
    """PT-15, S17: the CLAP and VST3 instruments in the plugin folder, for a note track's Instrument choice."""
    from ..services import plugins

    return plugins.instruments()


def _padded(mono: np.ndarray, rate: int, length: float) -> np.ndarray:
    """S7: a rendering made at least `length` seconds long with silence after it."""
    want = int(round(length * rate))
    return np.concatenate([mono, np.zeros(want - len(mono), dtype=mono.dtype)]) if want > len(mono) else mono


def _changes(points: list[tuple[float, float]] | None, rate: int, low: float, high: float) -> list[tuple[int, float]]:
    """P1: [seconds, value] changes as the core takes them: frames, values held to their range, non-finite ones dropped."""
    return [(max(0, int(round(t * rate))), min(high, max(low, float(v)))) for t, v in points or [] if np.isfinite(t) and np.isfinite(v)]


def _render(notes: list[dict], rate: int, patch: Patch, name: str, sampler: Sampler | None = None, plugin: str | None = None, length: float = 0.0, instrument: CoreInstrument | None = None, bend: list | None = None, modulation: list | None = None, plugin_state: str | None = None) -> dict:
    expression = {"bend": _changes(bend, rate, -48.0, 48.0), "modulation": _changes(modulation, rate, 0.0, 1.0)}
    expression = {k: v for k, v in expression.items() if v}
    if patch.wave not in WAVES:
        raise HTTPException(status_code=422, detail=f"no waveform named {patch.wave} (one of {', '.join(WAVES)})")
    if not notes:
        if length <= 0:
            raise HTTPException(status_code=422, detail="no notes to render")
        silence = np.zeros(max(1, int(round(length * rate))), dtype="<f4")
        return media.import_wav(f"{name}.wav", _wav_bytes([silence, silence], rate))
    frames = [(int(round(n["start"] * rate)), max(1, int(round(n["length"] * rate))), int(n["pitch"]), int(n["velocity"])) for n in notes]
    if plugin is not None:
        # PT-15, S17: the notes played on a CLAP or VST3 instrument by the plugin host
        from ..services import plugins

        try:
            return plugins.play_instrument(plugin, frames, rate, name, plugin_state, expression)
        except media.MediaError as err:
            raise HTTPException(status_code=422, detail=str(err)) from err
    core = media._require_core()
    if instrument is not None:
        if instrument.kind not in ("subtractive", "drums", "fm", "wavetable"):
            raise HTTPException(status_code=422, detail=f"no instrument named {instrument.kind} (subtractive, drums, fm or wavetable)")
        raw = core.render_instrument(frames, rate, instrument.kind, [float(v) for v in instrument.values], **expression)
        out = _padded(np.frombuffer(raw, dtype="<f4").copy(), rate, length)
        return media.import_wav(f"{name}.wav", _wav_bytes([out, out], rate))
    if sampler is not None and sampler.zones:
        # v2.38.0: every zone's media mixed to mono once (zones often share a sample), then all of them in the core
        from ..services import tools

        loaded: dict[str, tuple[bytes, int]] = {}
        zones = []
        for z in sampler.zones:
            if z.media not in loaded:
                try:
                    view, sample_rate = tools._wav_view(z.media)
                except (KeyError, FileNotFoundError) as err:
                    raise HTTPException(status_code=404, detail="a sampler zone's media is not in the session") from err
                except (OSError, ValueError, media.MediaError) as err:
                    raise HTTPException(status_code=422, detail=f"a sampler zone's media cannot be read: {err}") from err
                loaded[z.media] = (np.asarray(view, dtype=np.float32).mean(axis=1).astype("<f4").tobytes(), int(sample_rate))
            data, sample_rate = loaded[z.media]
            zones.append((data, sample_rate, z.values()))
        raw = core.render_multisampled(frames, rate, zones, sampler.attack, sampler.release, **expression)
        out = _padded(np.frombuffer(raw, dtype="<f4").copy(), rate, length)
        return media.import_wav(f"{name}.wav", _wav_bytes([out, out], rate))
    if sampler is not None:
        # PT-15: the sampler plays the media, mixed to mono, re-pitched from its root, through the patch's envelope
        from ..services import tools

        try:
            view, sample_rate = tools._wav_view(sampler.media)
        except (KeyError, FileNotFoundError) as err:
            raise HTTPException(status_code=404, detail="no media with that id for the sampler") from err
        except (OSError, ValueError, media.MediaError) as err:
            raise HTTPException(status_code=422, detail=f"the sampler's media cannot be read: {err}") from err
        mono = np.asarray(view, dtype=np.float32).mean(axis=1).astype("<f4")
        raw = core.render_sampled(frames, rate, mono.tobytes(), int(sample_rate), sampler.root, patch.attack, patch.decay, patch.sustain, patch.release, patch.gain, **expression)
        out = _padded(np.frombuffer(raw, dtype="<f4").copy(), rate, length)
        return media.import_wav(f"{name}.wav", _wav_bytes([out, out], rate))
    try:
        raw = core.render_notes(frames, rate, patch.wave, patch.attack, patch.decay, patch.sustain, patch.release, patch.gain, patch.cutoff, patch.resonance, **expression)
    except TypeError:
        raw = core.render_notes(frames, rate, patch.wave, patch.attack, patch.decay, patch.sustain, patch.release, patch.gain)
    mono = _padded(np.frombuffer(raw, dtype="<f4").copy(), rate, length)
    return media.import_wav(f"{name}.wav", _wav_bytes([mono, mono], rate))


@router.post("/import", status_code=201)
async def import_midi(request: Request, rate: int = 48000) -> dict:
    """A .mid file as tracks (S8): each track's name, notes and controllers (seconds) and its rendering by the built-in
    instrument as media, with the file's tempo map, meters, markers and keys; `notes` and `media` are the first
    track's, as before."""
    data = await request.body()
    try:
        song = await asyncio.to_thread(midi.read_song, data)
    except midi.MidiError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    if not song["tracks"]:
        raise HTTPException(status_code=422, detail="the file has no notes")
    base = unquote(request.headers.get("x-filename") or "notes.mid").rsplit(".", 1)[0]
    for track in song["tracks"]:
        track["media"] = await asyncio.to_thread(_render, track["notes"], rate, Patch(), track["name"] if len(song["tracks"]) > 1 else base)
    first = song["tracks"][0]
    return {**song, "notes": first["notes"], "media": first["media"]}


@router.post("/from-audio", status_code=201)
def midi_from_audio(media_id: str, mode: str = "melodic", start: float = 0.0, length: float | None = None, rate: int = 48000) -> dict:
    """PT-13: a clip's audio as MIDI notes (melodic, polyphonic or rhythmic, services/audio_midi.py) and their rendering
    by the built-in instrument, shaped as MIDI import answers so the interface makes the same note clip."""
    from ..services import audio_midi

    try:
        notes = audio_midi.to_notes(media_id, mode, start, length)
    except KeyError as err:
        raise HTTPException(status_code=404, detail="no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    if not notes:
        raise HTTPException(status_code=422, detail="no notes were found in this clip")
    name = f"{media.media_info(media_id)['name'].rsplit('.', 1)[0]} ({mode} MIDI)"
    duration = max(n["start"] + n["length"] for n in notes)
    return {"notes": notes, "tempo": 120.0, "duration": duration, "media": _render(notes, rate, Patch(), name)}


@router.post("/vocal-to-notes", status_code=201)
def vocal_to_notes(media_id: str, start: float = 0.0, length: float | None = None, rate: int = 48000) -> dict:
    """L5: a sung clip as notes (melodic), its pitch curve every 20 ms (MIDI, kept beside the notes so a resung clip can
    follow it) and its words with their times (Whisper), all timed from the span's start, and the notes' rendering; the
    interface puts the words' syllables on the notes."""
    from ..services import transcript, vocal_notes

    try:
        notes, curve = vocal_notes.to_notes(media_id, start, length)
    except KeyError as err:
        raise HTTPException(status_code=404, detail="no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    if not notes:
        raise HTTPException(status_code=422, detail="no sung notes were found in this clip")
    end = start + length if length is not None else float("inf")
    try:
        heard = transcript.transcript(media_id)
    except ImportError as err:
        raise HTTPException(status_code=409, detail="the words need transcripts installed: pip install -r requirements_transcript.txt") from err
    words = [{"text": w["text"], "start": round(w["start"] - start, 3), "end": round(w["end"] - start, 3)} for w in heard["words"] if start - 0.05 <= w["start"] < end]
    name = f"{media.media_info(media_id)['name'].rsplit('.', 1)[0]} (notes and lyrics)"
    duration = max(n["start"] + n["length"] for n in notes)
    return {"notes": notes, "curve": curve, "words": words, "language": heard.get("language", "en"), "tempo": 120.0, "duration": duration, "media": _render(notes, rate, Patch(), name)}


@router.post("/render", status_code=201)
def render_notes(body: RenderRequest) -> dict:
    """Edited notes rendered again by the built-in instrument, as new media (S7: at least `length` seconds long, and
    silence of that length for no notes)."""
    return _render([n.model_dump() for n in body.notes], body.rate, body.patch, body.name, body.sampler, body.plugin, body.length, body.instrument, body.bend, body.modulation, body.pluginState)


@router.get("/instrument-params")
def instrument_params(kind: str) -> list[dict]:
    """S14: the core's parameters for the subtractive (`subtractive`), drum (`drums`), FM (`fm`) or wavetable
    (`wavetable`) synth, in the order it takes their values."""
    import json

    try:
        return json.loads(media._require_core().instrument_params(kind))
    except ValueError as err:
        raise HTTPException(status_code=404, detail=str(err)) from err
