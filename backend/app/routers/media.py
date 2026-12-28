import asyncio
import os
import tempfile
from pathlib import Path
from urllib.parse import unquote

from fastapi import APIRouter, Body, HTTPException, Request, Response
from fastapi.responses import FileResponse

from ..core.paths import media_dir
from ..services import media

router = APIRouter()
MAX_PICTURE_BYTES = 2 * 1024**3


def _rate(value: str | None) -> int | None:
    if value is None:
        return None
    try:
        rate = int(value)
    except ValueError as err:
        raise HTTPException(400, "rate must be a whole number of hertz") from err
    if not 8000 <= rate <= 384000:
        raise HTTPException(400, "rate must be between 8000 and 384000")
    return rate


@router.post("/media", status_code=201)
async def import_media(request: Request) -> dict:
    """Streamed to disk as it arrives, so a file of hours is never whole in memory; `take=1` marks a recording made here,
    which the import limit does not apply to."""
    name = unquote(request.headers.get("x-filename", "untitled.wav"))[:255]
    rate = _rate(request.query_params.get("rate"))
    most = None if request.query_params.get("take") == "1" else media.MAX_IMPORT_BYTES
    fd, tmp = tempfile.mkstemp(dir=media_dir(), prefix=".tmp-")
    size, refused = 0, None
    try:
        with os.fdopen(fd, "wb") as part:
            # what arrives after a refusal is still read, or the page never gets to see the reason
            async for block in request.stream():
                size += len(block)
                if refused or (most and size > most):
                    continue
                try:
                    part.write(block)
                except OSError as err:
                    refused = err
        if refused:
            raise refused
        if not size:
            raise HTTPException(400, "the request carried no audio")
        if most and size > most:
            raise HTTPException(415, media.too_large(size))
        return await asyncio.to_thread(media.import_audio_file, name, Path(tmp), rate)
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(415, str(err)) from err
    except OSError as err:
        raise HTTPException(507, f"the audio could not be written to the disk: {media.disk_reason(err)}") from err
    finally:
        Path(tmp).unlink(missing_ok=True)


@router.post("/pictures", status_code=201)
async def import_picture(request: Request) -> dict:
    """PLAN_v13 S15: a movie as the session's picture (services/picture.py), proxied when the page cannot play it, and
    its sound imported as media when it has any ({picture, audio})."""
    from ..services import picture

    name = unquote(request.headers.get("x-filename", "picture.mov"))[:255]
    data = await request.body()
    if not data:
        raise HTTPException(400, "the request carried no movie")
    if len(data) > (most := min(media.MAX_IMPORT_BYTES, MAX_PICTURE_BYTES)):
        raise HTTPException(413, media.too_large(len(data), most))
    try:
        info = await asyncio.to_thread(picture.import_picture, name, data)
    except media.MediaError as err:
        raise HTTPException(415, str(err)) from err
    try:
        audio = await asyncio.to_thread(media.import_audio, name, data, _rate(request.query_params.get("rate")))
    except media.MediaError:
        audio = None
    return {"picture": info, "audio": audio}


@router.get("/pictures/{picture_id}")
def picture_info(picture_id: str) -> dict:
    from ..services import picture

    try:
        return picture.record(picture_id)
    except KeyError as err:
        raise HTTPException(404, "no picture with that id") from err


@router.get("/pictures/{picture_id}/movie")
def picture_movie(picture_id: str) -> FileResponse:
    """The movie the page plays (its proxy when it has one), with byte ranges for seeking."""
    from ..services import picture

    try:
        path = picture.movie_path(picture_id)
    except KeyError as err:
        raise HTTPException(404, "no picture with that id") from err
    return FileResponse(path, media_type="video/mp4" if path.suffix == ".mp4" else "video/quicktime" if path.suffix == ".mov" else "application/octet-stream")


@router.get("/pictures/{picture_id}/sprite")
def picture_sprite(picture_id: str, times: str, height: int = 44) -> Response:
    """Frames at `times` (seconds, comma separated, at most 64) side by side as one PNG `height` pixels tall."""
    from ..services import picture

    try:
        at = [float(t) for t in times.split(",") if t.strip()]
        return Response(content=picture.sprite(picture_id, at, height), media_type="image/png", headers={"Cache-Control": "max-age=3600"})
    except KeyError as err:
        raise HTTPException(404, "no picture with that id") from err
    except ValueError as err:
        raise HTTPException(422, "times must be numbers") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/library")
def library_catalogue() -> list[dict]:
    from ..services import library

    return library.catalogue()


@router.post("/media/{media_id}/three-way", status_code=201)
def three_way(media_id: str, body: dict = Body(default={})) -> dict:
    """Speech, music and ambience (services/three_way.py): a range split into three parts that sum back to it exactly."""
    from ..services import three_way as tw

    end = body.get("end")
    try:
        return tw.split(media_id, float(body.get("start") or 0), float(end) if end is not None else None)
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/speech")
def speech_regions(media_id: str) -> dict:
    """Where someone is speaking (services/vad.py: Silero VAD, ported from formcut), in the media's seconds."""
    from ..services import vad

    try:
        return {"regions": vad.regions(media_id), "step": vad.STEP}
    except media.MediaError as err:
        raise HTTPException(404, str(err)) from err


@router.get("/media/{media_id}/speech/cut")
def speech_safe_cut(media_id: str, at: float) -> dict:
    """formcut's speech-safe cut rule at `at` seconds: unsafe with speech on both sides within 100 ms."""
    from ..services import vad

    try:
        return vad.cut_is_safe(media_id, at)
    except media.MediaError as err:
        raise HTTPException(404, str(err)) from err


@router.post("/media/sync")
def sync_by_sound(body: dict = Body(...)) -> dict:
    """Takes lined up by their sound (services/sync.py): {"reference": {"media", "in"}, "others": [{"media", "in"}]}, each
    other's lag in seconds (positive: it ran late) and the match's strength."""
    from ..services import sync

    try:
        ref, others = body["reference"], list(body.get("others", []))
        return {"lags": sync.sync(ref, others, int(body.get("rate", 48000)), float(body.get("seconds", 120.0)))}
    except (KeyError, TypeError) as err:
        raise HTTPException(422, "name a reference and the other takes") from err
    except media.MediaError as err:
        raise HTTPException(404, str(err)) from err


@router.post("/media/sync/jobs", status_code=202)
def start_line_up(body: dict = Body(...)) -> dict:
    """A session's clips lined up as a job (services/line_up.py): {"clips": [{"id", "media", "start", "length", "in",
    "fixed"}], "reference": [ids], "drift"}, times in seconds; a fixed clip's audio is never replaced."""
    from ..services import line_up

    try:
        return line_up.start(body)
    except line_up.LineUpError as err:
        raise HTTPException(err.status, str(err)) from err


@router.get("/media/sync/jobs/{job_id}")
def line_up_status(job_id: str) -> dict:
    from ..services import line_up

    try:
        return line_up.status(job_id)
    except line_up.LineUpError as err:
        raise HTTPException(err.status, str(err)) from err


@router.post("/media/sync/jobs/{job_id}/cancel")
def cancel_line_up(job_id: str) -> dict:
    from ..services import line_up

    try:
        return line_up.cancel(job_id)
    except line_up.LineUpError as err:
        raise HTTPException(err.status, str(err)) from err


@router.get("/library/catalogue/search")
def catalogue_search(q: str, limit: int = 20) -> dict:
    """DS-14: recorded sound effects and music on Wikimedia Commons matching the words, royalty-free licences only
    (public domain, CC0, CC BY), each with its credit (services/catalogue.py)."""
    from ..services import catalogue

    try:
        return {"results": catalogue.search(q, max(1, min(50, limit)))}
    except media.MediaError as err:
        raise HTTPException(status_code=502, detail=str(err)) from err


@router.get("/library/catalogue/preview")
def catalogue_preview(url: str) -> Response:
    """DS-14: a catalogue file's bytes for the interface to play before adding, from Commons' upload host only."""
    from ..services import catalogue

    try:
        data, kind = catalogue.preview(url)
    except media.MediaError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    return Response(content=data, media_type=kind)


@router.post("/library/catalogue/import", status_code=201)
def catalogue_import(body: dict = Body(...), rate: int | None = None) -> dict:
    """DS-14: a catalogue file imported as media ({"url", "title", "credit"}), its credit kept on the media for the
    session."""
    from ..services import catalogue

    try:
        return catalogue.import_item(str(body.get("url", "")), str(body.get("title", "")), str(body.get("credit", "")), rate)
    except media.MediaError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err


@router.get("/library/{item}/preview.wav")
def library_preview(item: str) -> Response:
    from ..services import library

    try:
        return Response(library.wav(item), media_type="audio/wav", headers={"Cache-Control": "max-age=3600"})
    except KeyError as err:
        raise HTTPException(404, "no library item with that name") from err


@router.post("/library/{item}", status_code=201)
def library_add(item: str, rate: int = 48000) -> dict:
    from ..services import library

    try:
        return library.add(item, rate)
    except KeyError as err:
        raise HTTPException(404, "no library item with that name") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/generate", status_code=201)
def generate_signal(kind: str, seconds: float = 5.0, rate: int = 48000, freq: float = 440.0, digits: str = "", waveform: str = "sine", amplitude: float = 0.5, freq_end: float = 8000.0, curve: str = "linear") -> dict:
    from ..services import tools

    try:
        return tools.generate(kind, seconds, _rate(str(rate)) or rate, freq, digits, waveform, amplitude, freq_end, curve)
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/clip-gain", status_code=201)
def media_clip_gain(media_id: str, payload: dict) -> dict:
    """PLAN_v13 S13, Render Clip Gain: {gainDb, envelope} written into a copy of the file (services/tools.clip_gain)."""
    from ..services import tools

    try:
        return tools.clip_gain(media_id, float(payload.get("gainDb", 0)), list(payload.get("envelope") or []))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (TypeError, ValueError) as err:
        raise HTTPException(422, f"the gain line cannot be read: {err}") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/render-chain", status_code=201)
def media_render_chain(media_id: str, payload: dict) -> dict:
    """PLAN_v13 S14: {chain: [track effect entries], label} rendered into a copy of the file through the audio core, as
    an export plays the chain (services/core_effects.render_chain)."""
    from ..services import core_effects

    chain = payload.get("chain")
    if not isinstance(chain, list):
        raise HTTPException(422, "chain must be a list of effects")
    try:
        return core_effects.render_chain(media_id, [f for f in chain if isinstance(f, dict)], str(payload.get("label") or "effects"))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/excerpt", status_code=201)
def media_excerpt(media_id: str, start: float, end: float) -> dict:
    from ..services import tools

    try:
        return tools.excerpt(media_id, start, end)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/transients")
def media_transients(media_id: str, sensitivity: float = 0.5) -> dict:
    """Transients in the file's own seconds, from the core."""
    try:
        media._check_id(media_id)
        path = media_dir() / f"{media_id}.wav"
        if not path.exists():
            raise KeyError(media_id)
        native = media._require_core()
        rate, found = native.onsets(path.read_bytes(), max(0.0, min(1.0, float(sensitivity))))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except (media.MediaError, ValueError) as err:
        raise HTTPException(422, str(err)) from err
    return {"rate": rate, "seconds": [round(s / rate, 6) for s in found]}


@router.post("/media/{media_id}/deconstruct", status_code=201)
def media_deconstruct(media_id: str, start: float = 0.0, end: float | None = None, tonalSens: float = 5.0, transientSens: float = 5.0,
                      rebalance: bool = False, tonalDb: float = 0.0, noisyDb: float = 0.0, transientDb: float = 0.0) -> list[dict]:
    from ..services import separate

    try:
        # RX-15: the split sensitivities, and with rebalance=true one result of the parts at their gains
        gains = (tonalDb, noisyDb, transientDb) if rebalance else None
        return separate.deconstruct(media_id, start, end, tonal_sens=tonalSens, transient_sens=transientSens, gains_db=gains)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except separate.SeparationUnavailable as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/separate", status_code=201)
def media_separate(media_id: str, start: float = 0.0, end: float | None = None) -> list[dict]:
    from ..services import separate

    try:
        return separate.separate(media_id, start, end)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except separate.SeparationUnavailable as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/mic-check")
def media_mic_check(media_id: str) -> dict:
    from ..services import tools

    try:
        return tools.mic_check(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/repair-assistant")
def media_repair_assistant(media_id: str) -> dict:
    from ..services import repair_assistant

    try:
        return repair_assistant.analyse(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/repair-assistant")
def media_repair_assistant_apply(media_id: str, intensity: str = "medium") -> dict:
    from ..services import repair_assistant

    try:
        return repair_assistant.apply(media_id, intensity)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media")
def media_list(query: str = "", limit: int = 100, offset: int = 0) -> dict:
    """The stored media, newest first, a page at a time (services/media.py: list_media)."""
    return media.list_media(query, limit, offset)


@router.get("/vamp/plugins")
def vamp_plugins() -> list[dict]:
    """AU-40: the Vamp analysis plugins on the Vamp path, with their parameters and outputs."""
    from ..services import vamp

    try:
        return vamp.list_plugins()
    except media.MediaError as err:
        raise HTTPException(503, str(err)) from err


@router.post("/media/{media_id}/vamp")
def media_vamp(media_id: str, payload: dict) -> dict:
    """AU-40: {"key", "params"}: the Vamp plugin run on the media (services/vamp.py); every output's features."""
    from ..services import vamp

    try:
        return vamp.run(media_id, str(payload.get("key", "")), payload.get("params") or {})
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/nyquist", status_code=201)
def media_nyquist(media_id: str, payload: dict) -> dict:
    """AU-28: {"code"} (a Nyquist Prompt) or {"plugin", "values"} (one of the bundled Nyquist plug-ins and its
    controls) run on the clip by the Nyquist interpreter (services/nyquist.py); a sound comes back as new media."""
    from ..services import nyquist

    try:
        return nyquist.run(media_id, payload.get("code"), payload.get("plugin"), payload.get("values") or {})
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/nyquist/plugins")
def nyquist_plugins() -> list[dict]:
    """AU-28: the bundled Nyquist plug-ins that process audio, with their controls."""
    from ..services import nyquist

    return nyquist.list_plugins()


@router.post("/nyquist/plugins/install")
def nyquist_plugins_install() -> dict:
    """The Nyquist plug-ins (GPL-2.0) are not part of formwav: this downloads them on the person's request, pinned."""
    from ..services import nyquist

    try:
        return nyquist.install_plugins()
    except media.MediaError as err:
        raise HTTPException(502, str(err)) from err


@router.post("/media/{media_id}/debleed-clicks", status_code=201)
def media_debleed_clicks(media_id: str, amount: float = 100.0) -> dict:
    """RX-05 without a reference: a headphone click track found by its steady tempo and taken out (services/effects.py:
    debleed_clicks); a recording with no click track is answered with 422 and left alone."""
    from ..services import effects

    try:
        return effects.debleed_clicks(media_id, max(0.0, min(100.0, amount)))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/debleed", status_code=201)
def media_debleed(media_id: str, reference: str, offset: int = 0, amount: float = 100.0, pathMs: float | None = None) -> dict:
    """The recording with what leaked into it from the reference subtracted (services/effects.py: debleed); pathMs
    fits a longer path than the default 2.7 ms (a room between the source and the mic, up to 500 ms)."""
    from ..services import effects

    if reference == media_id:
        raise HTTPException(422, "the reference must be another recording")
    try:
        return effects.debleed(media_id, reference, offset, max(0.0, min(100.0, amount)), pathMs)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/pcm")
def media_pcm(media_id: str, start: int = 0, frames: int = 480000) -> Response:
    """Interleaved little-endian float32 frames from `start` (at most 100 s at 48 kHz per request), read from the stored
    WAV mapped from disk, so a long file can be streamed into the player in pieces."""
    import numpy as np

    from ..services import tools

    try:
        view, rate = tools._wav_view(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err
    total = int(view.shape[0])
    start = max(0, min(int(start), total))
    count = max(0, min(int(frames), 4_800_000, total - start))
    data = np.ascontiguousarray(view[start : start + count], dtype="<f4").tobytes()
    headers = {"X-Frames": str(count), "X-Start": str(start), "X-Total-Frames": str(total), "X-Channels": str(int(view.shape[1])), "X-Sample-Rate": str(rate)}
    return Response(data, media_type="application/octet-stream", headers=headers)


@router.get("/media/{media_id}/samples")
def media_samples(media_id: str, start: int = 0, count: int = 256) -> dict:
    from ..services import tools

    try:
        return tools.samples(media_id, start, count)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/draw", status_code=201)
async def media_draw(media_id: str, request: Request) -> dict:
    from ..services import tools

    try:
        body = await request.json()
        channel = body.get("channel")
        return await asyncio.to_thread(tools.draw, media_id, int(body.get("start", 0)), list(body.get("values", [])), None if channel is None else int(channel))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, TypeError, ValueError) as err:
        raise HTTPException(422, str(err)) from err


async def roomtone_gap(request: Request) -> dict:
    """RX-01: room tone for a gap between clips, moving from the left clip's edge to the right clip's."""
    from ..services import tools

    try:
        b = await request.json()
        edge = lambda e: (str(e["media"]), float(e["from"]), float(e["to"]))  # noqa: E731
        return await asyncio.to_thread(tools.gap_tone, edge(b["left"]), edge(b["right"]) if b.get("right") else None, float(b["seconds"]), str(b.get("seed", "")))
    except KeyError as err:
        raise HTTPException(404 if "media" not in str(err) and "left" not in str(err) and "seconds" not in str(err) else 422, f"missing or unknown {err}") from err
    except (TypeError, ValueError, media.MediaError) as err:
        raise HTTPException(422, str(err)) from err


router.add_api_route("/roomtone/gap", roomtone_gap, methods=["POST"], status_code=201)


@router.post("/media/{media_id}/room-tone", status_code=201)
async def media_room_tone(media_id: str, request: Request) -> dict:
    from ..services import tools

    try:
        b = await request.json()
        times = [float(b[k]) for k in ("learnFrom", "learnTo", "fillFrom", "fillTo")]
    except (KeyError, TypeError, ValueError) as err:
        raise HTTPException(422, "send learnFrom, learnTo, fillFrom and fillTo in seconds") from err
    try:
        return await asyncio.to_thread(tools.room_tone, media_id, str(b.get("learnMedia", media_id)), *times)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/batch")
def batch_process(body: dict = Body(...)) -> Response:
    """A queue of files processed outside a session (AP-03, RX-52): each uploaded file run through the chain's steps
    in order and the results returned together as a zip, named after the files, the session untouched."""
    import io
    import zipfile

    from ..core.paths import media_dir
    from ..services import effects

    ids, steps = body.get("media") or [], body.get("steps") or []
    if not isinstance(ids, list) or not 1 <= len(ids) <= 50 or not isinstance(steps, list) or not 1 <= len(steps) <= 16:
        raise HTTPException(422, "a batch is 1 to 50 files and a chain of 1 to 16 steps")
    buffer = io.BytesIO()
    names: set[str] = set()
    try:
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for mid in ids:
                stem = str(media.media_info(mid).get("name") or mid).rsplit(".", 1)[0]
                current = mid
                for step in steps:
                    if not isinstance(step, dict) or not isinstance(step.get("name"), str):
                        raise HTTPException(422, "each step names an effect")
                    current = effects.apply(current, step["name"], step.get("params") or None)["id"]
                name, n = f"{stem} (processed).wav", 2
                while name in names:
                    name, n = f"{stem} (processed {n}).wav", n + 1
                names.add(name)
                archive.write(media_dir() / f"{current}.wav", arcname=name)
    except KeyError as err:
        raise HTTPException(404, "a file in the batch is not in the engine") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=buffer.getvalue(), media_type="application/zip", headers={"X-Files": str(len(ids)), "Content-Disposition": 'attachment; filename="batch.zip"'})


@router.get("/media/{media_id}/similar")
def media_similar(media_id: str, start: int, length: int, threshold: float = 0.8) -> list[dict]:
    """Events like the reference range (RX-22): positions in the media's frames with their similarity."""
    from ..services import tools

    try:
        return tools.find_similar(media_id, start, length, max(0.3, min(threshold, 0.99)))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/stats")
def media_stats(media_id: str) -> dict:
    from ..services import tools

    try:
        return tools.stats(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/spectrum")
def media_spectrum(media_id: str, fft: int = 4096, start: float = 0.0, end: float = 0.0, channel: str = "both") -> dict:
    """An averaged spectrum at a chosen FFT size over a range (RX-43, AA-03); channel both, mid or side (RX-54)."""
    from ..services import tools

    if channel not in ("both", "mid", "side"):
        raise HTTPException(422, "channel is both, mid or side")
    try:
        return tools.spectrum(media_id, fft, start, end, channel)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/spectrogram.png")
def media_spectrogram(media_id: str, w: int = 640, h: int = 240, legend: bool = True, channel: str = "both", fscale: str = "lin") -> Response:
    from ..services import tools

    if channel not in ("both", "mid", "side"):
        raise HTTPException(422, "channel is both, mid or side")
    if fscale not in ("lin", "log"):
        raise HTTPException(422, "fscale is lin or log")
    try:
        return Response(content=tools.spectrogram_png(media_id, w, h, legend, channel, fscale), media_type="image/png")
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/transcript/speakers")
async def media_transcript_speakers(media_id: str, request: Request) -> dict:
    """DS-12, RX-59: {"speakers": optional count}: the transcript's words labelled by speaker, told apart by voice."""
    from ..services import transcript

    try:
        b = await request.json() if (await request.body()) else {}
        count = int(b["speakers"]) if isinstance(b, dict) and b.get("speakers") else None
        return await asyncio.to_thread(transcript.diarize, media_id, count, str(b.get("model", "")) if isinstance(b, dict) else "")
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.put("/media/{media_id}/transcript/word")
async def media_transcript_word(media_id: str, request: Request) -> dict:
    from ..services import transcript

    try:
        b = await request.json()
        index, start, end = int(b["index"]), float(b["start"]), float(b["end"])
    except (KeyError, TypeError, ValueError) as err:
        raise HTTPException(422, "send index, start and end (the media file's seconds)") from err
    try:
        return transcript.set_word(media_id, index, start, end, str(b.get("model", "")), b.get("text") if isinstance(b.get("text"), str) else None)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/transcript")
def media_transcript(media_id: str, model: str = "") -> dict:
    from ..services import transcript

    try:
        return transcript.transcript(media_id, model)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except transcript.TranscriptUnavailable as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/effects")
def list_effects() -> list[dict]:
    from ..services import effects

    return effects.catalogue()


@router.get("/plugins")
def list_plugins(refresh: bool = False) -> dict:
    """The CLAP, VST3, LV2 and AU plugins installed here (services/plugins.py), each with its maker (vendor) when it
    names one, and those that could not be read with the reason (error); refresh=1 scans again."""
    from ..services import plugins

    return {"plugins": plugins.scan(refresh)}


@router.get("/plugins/folders")
def plugin_folders() -> dict:
    """The plug-in folders added in Settings, and those FORMWAV_PLUGIN_PATH named at start (shown, not editable)."""
    from ..services import plugins

    return {"folders": plugins.folders(), "environment": plugins.environment_folders()}


@router.put("/plugins/folders")
def plugin_folders_save(request: Request, payload: dict = Body(...)) -> dict:
    """Keep the plug-in folders given ({"folders": [full paths]}) and scan again; answers with them and the count found.
    Only the desktop window: a folder's plug-ins are loaded to be scanned."""
    from ..services import plugins

    if request.scope.get("formwav.remote"):
        raise HTTPException(status_code=403, detail="only the desktop can change the plug-in folders")
    try:
        kept = plugins.set_folders(payload.get("folders"))
    except ValueError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err
    return {"folders": kept, "environment": plugins.environment_folders(), "found": len(plugins.scan())}


@router.get("/plugins/execstack")
def plugin_execstack() -> dict:
    """Whether a plug-in that needs an executable stack loads in a helper process that allows one (Linux only)."""
    import sys

    from ..services import plugins

    return {"available": sys.platform.startswith("linux"), "enabled": plugins.execstack_helper()}


@router.put("/plugins/execstack")
def plugin_execstack_save(request: Request, payload: dict = Body(...)) -> dict:
    """Turn the executable-stack helper on or off ({"enabled": bool}) and scan again. Only the desktop window."""
    import sys

    from ..services import plugins

    if request.scope.get("formwav.remote"):
        raise HTTPException(status_code=403, detail="only the desktop can change how plug-ins load")
    if not isinstance(payload.get("enabled"), bool):
        raise HTTPException(status_code=422, detail="enabled is true or false")
    enabled = plugins.set_execstack_helper(payload["enabled"])
    return {"available": sys.platform.startswith("linux"), "enabled": enabled, "found": len(plugins.scan())}


@router.get("/plugins/params")
def plugin_params(name: str) -> dict:
    """A scanned plugin's parameters as effect controls (services/plugins.py), for its generated controls."""
    from ..services import plugins

    try:
        return {"params": plugins.params(name)}
    except media.MediaError as err:
        raise HTTPException(status_code=404, detail=str(err)) from err


@router.post("/plugins/edit")
def plugin_edit(payload: dict = Body(...)) -> dict:
    """S17 phase C: an installed CLAP plug-in's own editor opened (an X11 window on the engine's display) with the
    saved state given ({"name", "state"}); answers once the window is closed (or POST /plugins/edit/close) with the
    plug-in's state after editing."""
    from ..services import plugins

    try:
        values = payload.get("values") if isinstance(payload.get("values"), dict) else None
        bus = payload.get("bus") if isinstance(payload.get("bus"), int) and not isinstance(payload.get("bus"), bool) else None
        return plugins.edit(str(payload.get("name") or ""), payload.get("state") if isinstance(payload.get("state"), str) else None, values=values, bus=bus)
    except media.MediaError as err:
        raise HTTPException(status_code=422, detail=str(err)) from err


@router.post("/plugins/edit/close")
def plugin_edit_close(name: str | None = None) -> dict:
    """S17 phase C: closes the open editor of `name` (every open one without), as its window's own close does."""
    from ..services import plugins

    return {"asked": plugins.close_editor(name)}


@router.get("/ara/plugins")
def ara_plugins(refresh: bool = False) -> dict:
    """PT-24: the installed CLAP plug-ins that offer ARA (services/plugins.py), each with what it can analyze."""
    from ..services import plugins

    return {"plugins": plugins.ara_plugins(refresh)}


@router.post("/media/{media_id}/ara/analyze")
def ara_analyze(media_id: str, name: str) -> dict:
    """PT-24: the media analyzed by an ARA plug-in: the notes it found, and its stored state (an archive, base64) for
    the session to keep on the clip."""
    from ..services import plugins

    try:
        return plugins.ara_analyze(media_id, name)
    except media.MediaError as err:
        raise HTTPException(status_code=404 if "no installed" in str(err) else 400, detail=str(err)) from err


@router.post("/media/{media_id}/ara/render", status_code=201)
def ara_render(media_id: str, name: str, body: dict = Body(default={})) -> dict:
    """PT-24: the media rendered by an ARA plug-in as its playback renderer into new media, its state first restored from
    the archive in the body ({"archive": base64}) when the clip has one."""
    from ..services import plugins

    try:
        return plugins.ara_render(media_id, name, (body or {}).get("archive"))
    except media.MediaError as err:
        raise HTTPException(status_code=404 if "no installed" in str(err) else 400, detail=str(err)) from err


@router.get("/sam-audio/status")
def sam_audio_status() -> dict:
    """Which of SAM-Audio's preconditions are met: installed, Hugging Face login or a cached checkpoint, device."""
    from ..services import samaudio

    return samaudio.status()


@router.post("/media/{media_id}/isolate")
def isolate_sound(media_id: str, description: str, start: float | None = None, end: float | None = None,
                  spans: str = "", predict_spans: bool = False, candidates: int = 1) -> list:
    """SAM-Audio: the described sound and everything else from the region, as two media aligned with it; spans is a JSON
    list of [start, end] seconds from the region's start where the sound occurs (see services/samaudio.py)."""
    import json

    from ..services import samaudio
    from ..services.media import MediaError

    try:
        parsed = json.loads(spans) if spans else None
        if parsed is not None and not (isinstance(parsed, list) and all(isinstance(s, list) and len(s) == 2 for s in parsed)):
            raise ValueError
    except ValueError as err:
        raise HTTPException(422, "spans must be a JSON list of [start, end] pairs in seconds") from err
    try:
        return samaudio.isolate(media_id, description, start, end, parsed, predict_spans, candidates)
    except samaudio.Unavailable as err:
        raise HTTPException(503, str(err)) from err
    except MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/key")
def media_key(media_id: str, start: float | None = None, end: float | None = None) -> dict:
    """Musical key, Camelot code and confidence of the media or a region in its own seconds (see services/key.py)."""
    from ..services import key
    from ..services.media import MediaError

    try:
        return key.detect(media_id, start, end)
    except MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/tempo")
def media_tempo(media_id: str, start: float | None = None, end: float | None = None) -> dict:
    """Tempo and confidence of the media, or of a region in its own seconds (see services/tempo.py)."""
    from ..services import tempo
    from ..services.media import MediaError

    try:
        return tempo.detect(media_id, start, end)
    except MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/eq-match", status_code=201)
def eq_match(media_id: str, reference: str, start: float | None = None, end: float | None = None,
             tstart: float | None = None, tend: float | None = None) -> dict:
    """EQ match: new media with the reference region's tonal balance, measured against the target region
    when one is given (see services/eqmatch.py)."""
    from ..services import eqmatch
    from ..services.media import MediaError

    try:
        return eqmatch.eq_match(media_id, reference, start, end, tstart, tend)
    except MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/share/video")
def share_video(payload: dict) -> Response:
    """DS-08: {"document", "words": [{"text", "start", "end"}] (session seconds), "layout" (square, portrait or
    landscape), "title", "start", "end"}: the session, or that span of it, as a captioned waveform MP4."""
    from ..services import share

    try:
        mp4 = share.video(payload.get("document"), payload.get("words") or [], str(payload.get("layout") or "square"), str(payload.get("title") or ""), payload.get("start"), payload.get("end"))
    except (media.MediaError, ValueError, TypeError, KeyError) as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=mp4, media_type="video/mp4", headers={"Content-Disposition": 'attachment; filename="formwav-share.mp4"'})


@router.post("/media/{media_id}/remix", status_code=201)
def media_remix(media_id: str, payload: dict) -> dict:
    """AA-09: {"seconds"}: the media re-arranged on its beats to that length (services/remix.py)."""
    from ..services import remix

    try:
        return remix.remix(media_id, float(payload.get("seconds")))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.get("/media/{media_id}/notes")
def media_notes(media_id: str, poly: bool = False) -> dict:
    """PT-10: the media's notes (start, end, median pitch) and its pitch curve, for the note editor; with poly, the notes
    inside its chords (services/polyphonic.py), several at once."""
    from ..services import effects

    try:
        if poly:
            from ..services import polyphonic

            return polyphonic.find_notes(media_id)
        return effects.detect_notes(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/align", status_code=201)
def media_align(media_id: str, payload: dict) -> dict:
    """AA-12: {"guide", "guideIn", "guideLen", "takeIn", "takeLen", "smoothMs"}: this media (the replacement take)
    re-timed to follow the guide's span (services/align.py); new media as long as the guide's span."""
    from ..services import align

    try:
        return align.align(str(payload["guide"]), media_id, float(payload.get("guideIn", 0)), payload.get("guideLen"), float(payload.get("takeIn", 0)), payload.get("takeLen"), float(payload.get("smoothMs", 100)))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/retune-notes", status_code=201)
def media_retune_notes(media_id: str, payload: dict) -> dict:
    """PT-10: {"notes": [{"start", "end", "shift"}], "formants", "glide"}: those notes moved, everything else kept."""
    from ..services import effects

    try:
        if payload.get("poly"):
            # notes inside chords: each edit names its note by pitch as well as span ({"start", "end", "midi", "shift"})
            from ..services import polyphonic

            return polyphonic.move_notes(media_id, list(payload.get("notes") or []))
        return effects.retune_notes(media_id, payload.get("notes"), bool(payload.get("formants", True)), float(payload.get("glide", 30)))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/share/into-video")
def share_into_video(payload: dict) -> Response:
    """AP-02: {"document", "mediaId" (the audio a video was imported as), "at" (session seconds of the video's first
    frame)}: the video with the session's mix as its audio, the picture copied."""
    from ..services import share

    try:
        mp4 = share.into_video(payload.get("document"), str(payload.get("mediaId", "")), float(payload.get("at") or 0.0))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=mp4, media_type="video/mp4", headers={"Content-Disposition": 'attachment; filename="formwav-video.mp4"'})


@router.post("/media/{media_id}/warp", status_code=201)
def warp_media(media_id: str, payload: dict) -> dict:
    """PT-09: {"segments": [{"from", "to", "length"}, ...]} in seconds, the media re-timed piecewise between warp
    markers (services/effects.py: warp)."""
    from ..services import effects

    try:
        return effects.warp(media_id, payload.get("segments"))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/effect-masked", status_code=201)
def apply_effect_masked(media_id: str, payload: dict) -> dict:
    """AA-05: {"name", "params", "boxes": [{"from", "to", "low", "high"}, ...]}: the effect applied and its change kept
    only inside the drawn selection (services/effects.py: limit_to_boxes)."""
    from ..services import effects

    try:
        name = str(payload.get("name", ""))
        return effects.limit_to_boxes(media_id, effects.apply(media_id, name, payload.get("params") or None), payload.get("boxes"))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/heal-painted", status_code=201)
def heal_painted(media_id: str, payload: dict) -> dict:
    """AA-06, the heal brush: {"boxes": [{"from", "to", "low", "high"}, ...]} in the media's seconds and Hz, healed in
    one pass (services/effects.py: heal_painted)."""
    from ..services import effects

    try:
        return effects.heal_painted(media_id, payload.get("boxes"))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/effect", status_code=201)
def apply_effect(media_id: str, name: str, params: str = "", band_low: float | None = None, band_high: float | None = None) -> dict:
    import json

    from ..services import effects

    if band_low is not None and band_high is not None:
        # AU-31: any effect limited to a frequency band, the effect's change kept only inside it
        try:
            values = json.loads(params) if params else None
            return effects.limit_to_band(media_id, effects.apply(media_id, name, values), float(band_low), float(band_high))
        except KeyError as err:
            raise HTTPException(404, "no media with that id") from err
        except (media.MediaError, ValueError) as err:
            raise HTTPException(422, str(err)) from err

    try:
        values = json.loads(params) if params else None
    except json.JSONDecodeError as err:
        raise HTTPException(422, "params must be a JSON object") from err
    if values is not None and not isinstance(values, dict):
        raise HTTPException(422, "params must be a JSON object")
    try:
        return effects.apply(media_id, name, values)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/media/{media_id}/resample", status_code=201)
def resample(media_id: str, rate: int) -> dict:
    try:
        return media.resample_media(media_id, _rate(str(rate)) or rate)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(415, str(err)) from err


@router.get("/media/{media_id}")
def get_media(media_id: str) -> dict:
    try:
        return media.media_info(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(400, str(err)) from err


@router.get("/media/{media_id}/peaks")
def get_peaks(media_id: str, spp: int = 256) -> Response:
    try:
        samples_per_peak, channels, blocks, payload = media.peaks(media_id, max(1, spp))
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except media.MediaError as err:
        raise HTTPException(400, str(err)) from err
    headers = {
        "X-Samples-Per-Peak": str(samples_per_peak),
        "X-Channels": str(channels),
        "X-Blocks": str(blocks),
        "Cache-Control": "private, max-age=31536000, immutable",
    }
    return Response(content=payload, media_type="application/octet-stream", headers=headers)


@router.get("/media/{media_id}/audio")
def get_audio(media_id: str) -> FileResponse:
    try:
        media.media_info(media_id)
    except KeyError as err:
        raise HTTPException(404, "no media with that id") from err
    except media.MediaError as err:
        raise HTTPException(400, str(err)) from err
    return FileResponse(
        media_dir() / f"{media_id}.wav",
        media_type="audio/wav",
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )
