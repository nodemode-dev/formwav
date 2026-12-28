"""Native audio output (the core's NativeOutput, feature "native"): the session mixed by formwav's own Player straight
to an audio device, instead of in the browser's AudioWorklet.

The WebSocket speaks the worklet's protocol, so the interface drives native output with the messages it already sends
the worklet ("clips", "seek", "loop", "play", "stop") and reads back the worklet's own "position" report, about 30
times a second. Two messages differ: "open" chooses the device and rate (one output per connection, closed when the
connection ends, so a closed tab never holds the device), and "source" names a media id where the worklet receives
the samples themselves: the engine reads its own media store. Speed changes and the time track stay with the worklet;
native output plays at 1x. Origins are checked as for the terminal (core.security.ws_allowed).
"""

from __future__ import annotations

import asyncio
import base64
import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..core.security import ws_allowed
from ..services import media, plugins

router = APIRouter(prefix="/api/audio", tags=["audio"])


def _core():
    try:
        import formwav_dsp
    except ImportError:
        return None
    return formwav_dsp if hasattr(formwav_dsp, "NativeOutput") else None


@router.get("/devices")
def devices() -> dict:
    """Whether this engine has native output, and its output devices."""
    core = _core()
    return {"native": core is not None, "devices": core.NativeOutput.devices() if core else []}


async def _close(out) -> None:
    """v2.48.0: the output closed once an editor open on one of its instances has let it go (output_closed asked that
    editor to close; its last message may still be on its way)."""
    for _ in range(20):
        try:
            out.close()
            return
        except RuntimeError:
            await asyncio.sleep(0.1)


async def _live(out, msg: dict, ws: WebSocket) -> None:
    """v2.39.0: what a keyboard plays, on the output's live instrument: notes, bend, the mod wheel, a built-in synth, or a
    plug-in instrument (VST3, CLAP, LV2, AU) started in its helper process, which the page cannot run."""
    kind = msg.get("type")
    if kind == "live-note":
        out.live_note(max(0, min(127, int(msg.get("pitch") or 0))), max(0, min(127, int(msg.get("velocity") or 0))))
    elif kind == "live-bend":
        out.live_bend(float(msg.get("semitones") or 0))
    elif kind == "live-modulation":
        out.live_modulation(float(msg.get("depth") or 0))
    elif kind == "live-all-off":
        out.live_all_off()
    elif kind == "live-instrument":
        out.live_instrument(int(msg.get("kind") or 0), [float(v) for v in msg.get("values") or []])
    elif kind == "live-plugin":
        name = str(msg.get("id") or "")
        fmt, path, plugin = plugins._installed(name)
        if not plugin.get("instrument"):
            raise media.MediaError(f"{plugin['name']} is not an instrument")
        raw = msg.get("state")
        try:
            state = base64.b64decode(raw, validate=True) if isinstance(raw, str) and raw else None
        except ValueError as err:
            raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
        command = plugins.helper_command(fmt, "instrument", path, plugin["name"], state, [])
        # v2.48.0: known by the plug-in and its state, as a note clip's is, so the instance its editor changed is kept
        await asyncio.to_thread(out.live_plugin, json.dumps(command), json.dumps([name, raw if isinstance(raw, str) else ""]))
        await ws.send_text(json.dumps({"type": "live-plugin-ready", "id": name}))
    elif kind == "live-plugin-off":
        await asyncio.to_thread(out.live_plugin_off)


@router.websocket("/live")
async def live(ws: WebSocket) -> None:
    """v2.39.0: a plug-in instrument played from a keyboard while the page's own output plays in the browser: the
    engine opens the default output device for it alone and answers the same live messages as /native."""
    if not ws_allowed(ws.headers.get("origin"), ws.headers.get("host")):
        await ws.close(code=1008)
        return
    await ws.accept()
    core = _core()
    if core is None:
        await ws.send_text(json.dumps({"type": "error", "message": "this engine was built without native output"}))
        await ws.close()
        return
    out = None
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            try:
                if msg.get("type") == "open":
                    if out is None:
                        out = await asyncio.to_thread(core.NativeOutput, int(msg.get("rate") or 48000), None)
                        plugins.output_opened(out)
                    await ws.send_text(json.dumps({"type": "ready", "device": out.device, "rate": out.rate}))
                elif out is None:
                    raise ValueError("open the output first")
                else:
                    await _live(out, msg, ws)
            except (ValueError, KeyError, TypeError, OSError, media.MediaError) as err:
                await ws.send_text(json.dumps({"type": "error", "message": str(err)}))
    except WebSocketDisconnect:
        pass
    finally:
        if out is not None:
            plugins.output_closed(out)
            await asyncio.to_thread(out.live_plugin_off)
            await _close(out)


@router.websocket("/native")
async def native(ws: WebSocket) -> None:
    if not ws_allowed(ws.headers.get("origin"), ws.headers.get("host")):
        await ws.close(code=1008)
        return
    await ws.accept()
    core = _core()
    if core is None:
        await ws.send_text(json.dumps({"type": "error", "message": "this engine was built without native output"}))
        await ws.close()
        return
    out = None
    loaded: dict[int, str] = {}

    async def report_loop() -> None:
        while True:
            await asyncio.sleep(1 / 30)
            if out is not None:
                await ws.send_text(out.report())

    reporter = asyncio.create_task(report_loop())
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            kind = msg.get("type")
            try:
                if kind == "open":
                    if out is not None:
                        plugins.output_closed(out)
                        out.stop()
                        await _close(out)
                    out = None
                    loaded.clear()
                    out = await asyncio.to_thread(core.NativeOutput, int(msg.get("rate") or 48000), msg.get("device") or None)
                    plugins.output_opened(out)
                    await ws.send_text(json.dumps({"type": "ready", "device": out.device, "rate": out.rate}))
                elif out is None:
                    raise ValueError("open the output first")
                elif kind == "source":
                    number, media_id = int(msg["source"]), str(msg["mediaId"])
                    if loaded.get(number) != media_id:
                        media.media_info(media_id)  # a known media id, or MediaError
                        data = await asyncio.to_thread((media.media_dir() / f"{media_id}.wav").read_bytes)
                        await asyncio.to_thread(out.load_wav, number, data)
                        loaded[number] = media_id
                    await ws.send_text(json.dumps({"type": "loaded", "source": number}))
                elif kind == "clips":
                    # S17: a track's hosted plug-ins, each resolved against the scan (only an installed plug-in loads;
                    # v2.39.0: VST3, AU and LV2 in a helper process) and made by the core off the audio thread; one that
                    # cannot be made is said, its track playing without it
                    failed: list[str] = []
                    resolved = []
                    for entry in msg.get("plugins") or []:
                        try:
                            path, state, values = plugins.live_insert(plugins.held_entry(entry) if isinstance(entry, dict) else {})
                            resolved.append({"path": path, "state": list(state) if state else None, "values": values})
                        except media.MediaError as err:
                            failed.append(str(err))
                            resolved.append({"path": "", "values": []})
                    msg["plugins"] = resolved
                    failed += [e for e in await asyncio.to_thread(out.set_mix, json.dumps(msg)) if not e.startswith(": ")]
                    for message in failed:
                        await ws.send_text(json.dumps({"type": "plugin-error", "message": message}))
                elif isinstance(kind, str) and kind.startswith("live-"):
                    await _live(out, msg, ws)
                elif kind == "note-source":
                    # v2.41.0: a note clip played as MIDI: its instrument and notes ([on, off, pitch, velocity] flat)
                    flat = [float(v) for v in msg.get("notes") or []]
                    notes = [(int(flat[i]), int(flat[i + 1]), max(0, min(127, int(flat[i + 2]))), max(0, min(127, int(flat[i + 3])))) for i in range(0, len(flat) - 3, 4)]
                    if msg.get("plugin"):
                        # v2.42.0: a plug-in instrument's notes, played in its helper (kept while the plug-in and its
                        # state stay the same); the browser's engine plays the clip's rendered media instead
                        name = str(msg["plugin"])
                        fmt, path, plugin = plugins._installed(name)
                        if not plugin.get("instrument"):
                            raise media.MediaError(f"{plugin['name']} is not an instrument")
                        raw = msg.get("state")
                        try:
                            state = base64.b64decode(raw, validate=True) if isinstance(raw, str) and raw else None
                        except ValueError as err:
                            raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
                        command = plugins.helper_command(fmt, "instrument", path, plugin["name"], state, [])
                        key = json.dumps([name, raw if isinstance(raw, str) else ""])
                        await asyncio.to_thread(out.note_source_plugin, int(msg["id"]), max(1, int(msg.get("frames") or 1)), json.dumps(command), key, notes)
                        continue
                    out.note_source(int(msg["id"]), max(1, int(msg.get("frames") or 1)), int(msg.get("kind") or 0), [float(v) for v in msg.get("values") or []], notes)
                elif kind == "note-source-off":
                    await asyncio.to_thread(out.note_source_off, int(msg["id"]))
                elif kind == "seek":
                    out.seek(int(msg.get("position") or 0))
                elif kind == "loop":
                    out.set_loop(int(msg.get("start") or 0), int(msg.get("end") or 0))
                elif kind == "play":
                    out.play()
                elif kind == "stop":
                    out.stop()
                elif kind == "speed":
                    if float(msg.get("value") or 1) != 1:
                        raise ValueError("native output plays at 1x; speed changes play in the browser's engine")
            except (ValueError, KeyError, TypeError, OSError, media.MediaError) as err:
                await ws.send_text(json.dumps({"type": "error", "message": str(err)}))
    except WebSocketDisconnect:
        pass
    finally:
        reporter.cancel()
        if out is not None:
            plugins.output_closed(out)
            out.stop()
            await _close(out)


# The comparison's Multitrack recording row: capture through the engine, every channel of an interface (a browser's
# capture stops at two). One recording at a time; a thread drains the take every quarter second into a file per track
# (the channels that track records), so a long take with many channels never sits whole in memory.
import logging  # noqa: E402
import shutil  # noqa: E402
import struct  # noqa: E402
import tempfile  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
import uuid  # noqa: E402
from pathlib import Path  # noqa: E402

from fastapi import HTTPException  # noqa: E402
from pydantic import BaseModel  # noqa: E402

from ..core.paths import data_dir  # noqa: E402

_rec: dict = {"now": None}
_ended: dict[str, dict] = {}
_rec_lock = threading.Lock()
WATCHED_SECONDS, UNWATCHED_SECONDS = 90, 900
HEADER_BYTES = 80


class RecordTrack(BaseModel):
    trackId: str
    channels: list[int]
    name: str = ""


class RecordStart(BaseModel):
    device: str | None = None
    rate: int = 48000
    deviceChannels: int | None = None  # the interface's width, as an I/O set-up names it; the most it offers when absent
    tracks: list[RecordTrack]
    watched: bool = False  # the caller asks for /record/levels while it records, so its silence means it has gone


def _capture() -> object:
    core = _core()
    if core is None or not hasattr(core, "NativeInput"):
        raise HTTPException(501, "this engine was built without native capture")
    return core


def _drain(rec: dict, raw: bytes) -> None:
    """Interleaved frames from the device, split into each track's channels and appended to its file. What a full disk
    would not take waits, whole and in order, for the next call."""
    import numpy as np

    if raw:
        rec["waiting"].append(raw)
    while rec["waiting"]:
        x = np.frombuffer(rec["waiting"][0], dtype="<f4").reshape(-1, rec["channels"])
        for t in rec["tracks"]:
            f = rec["files"][t.trackId]
            f.seek(HEADER_BYTES + rec["frames"] * 4 * len(t.channels))
            part = memoryview(np.ascontiguousarray(x[:, t.channels])).cast("B")
            while part:
                part = part[f.write(part):]
        rec["frames"] += x.shape[0]
        rec["waiting"].pop(0)


def _header(channels: int, rate: int, frames: int = 0) -> bytes:
    """A float WAV's header, always HEADER_BYTES long. Without frames it reads as unfinished (all that follows is the
    take, should nobody get to finish it); past 4 GB it is RF64."""
    width = 4 * channels
    size = frames * width
    fmt = b"fmt " + struct.pack("<IHHIIHH", 16, 3, channels, rate, rate * width, width, 32)
    if HEADER_BYTES + size > 0xFFFFFFFF:
        ds64 = b"ds64" + struct.pack("<IQQQI", 28, HEADER_BYTES - 8 + size, size, frames, 0)
        return b"RF64" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE" + ds64 + fmt + b"data" + struct.pack("<I", 0xFFFFFFFF)
    return b"RIFF" + struct.pack("<I", HEADER_BYTES - 8 + size) + b"WAVEJUNK" + struct.pack("<I28x", 28) + fmt + b"data" + struct.pack("<I", size)


def _store(rec: dict) -> list[dict]:
    """The take ended, if it still runs, and each track's file moved into the media store. A failure keeps everything
    where it is, so asking again goes on from there."""
    with rec["lock"]:
        try:
            if rec["input"] is not None:
                rec["stop"].set()
                rec["thread"].join()
                rest = rec["input"].stop()
                rec["input"].close()
                rec["input"] = None
                if rest:
                    rec["waiting"].append(rest)
            _drain(rec, b"")
            for t in rec["tracks"]:
                if t.trackId in rec["stored"]:
                    continue
                f = rec["files"][t.trackId]
                if not f.closed:
                    f.seek(0)
                    f.write(_header(len(t.channels), rec["rate"], rec["frames"]))
                    f.close()
                label = t.name or f"input {'+'.join(str(c + 1) for c in t.channels)}"
                rec["stored"][t.trackId] = media.import_wav_file(f"{label} (native take).wav", Path(f.name))
        except OSError as err:
            raise HTTPException(507, f"the recording could not be stored: {media.disk_reason(err)}; it is kept in this folder: {rec['folder']}") from err
        shutil.rmtree(rec["folder"], ignore_errors=True)
        return [{"trackId": t.trackId, "channels": t.channels, "media": rec["stored"][t.trackId]} for t in rec["tracks"]]


def _discard(rec: dict) -> None:
    with rec["lock"]:
        rec["stop"].set()
        rec["thread"].join()
        if rec["input"] is not None:
            rec["input"].close()
            rec["input"] = None
        for f in rec["files"].values():
            f.close()
        shutil.rmtree(rec["folder"], ignore_errors=True)


def _end_left() -> None:
    """A take whose window has gone ends the way its own stop would have ended it, its audio in the media store."""
    with _rec_lock:
        rec = _rec["now"]
        if rec is None or time.monotonic() < rec["until"]:
            return
        _rec["now"] = None
        _ended[rec["id"]] = rec
    try:
        _store(rec)
    except HTTPException as err:
        logging.getLogger("formwav").warning("a take left recording: %s", err.detail)


@router.get("/inputs")
def inputs() -> dict:
    """The interfaces native capture can open, each with its most channels."""
    core = _core()
    if core is None or not hasattr(core, "native_input_devices"):
        return {"native": False, "inputs": []}
    return {"native": True, "inputs": [{"name": n, "channels": ch} for n, ch in core.native_input_devices()]}


@router.post("/record/start")
def record_start(body: RecordStart) -> dict:
    """Opens the interface with the most channels it offers and starts a take; each track names the channels it takes."""
    core = _capture()
    if not body.tracks or any(not t.channels or min(t.channels) < 0 for t in body.tracks):
        raise HTTPException(422, "each track names the channels it records")
    _end_left()
    with _rec_lock:
        if _rec["now"] is not None:
            raise HTTPException(409, "the engine is already recording for another window")
        try:
            inp = core.NativeInput(body.rate, body.device, body.deviceChannels)
        except ValueError as err:
            raise HTTPException(404, str(err)) from err
        need = max(c for t in body.tracks for c in t.channels) + 1
        if inp.channels < need:
            inp.close()
            raise HTTPException(422, f"{inp.device} has {inp.channels} channels; channel {need} was asked for")
        try:
            (data_dir() / "captures").mkdir(parents=True, exist_ok=True)
            folder = Path(tempfile.mkdtemp(prefix=time.strftime("%Y-%m-%d_%H.%M_"), dir=data_dir() / "captures"))
            files = {t.trackId: open(folder / f"{i + 1}.wav", "wb", buffering=0) for i, t in enumerate(body.tracks)}
            for t in body.tracks:
                files[t.trackId].write(_header(len(t.channels), inp.rate))
        except OSError as err:
            inp.close()
            raise HTTPException(507, f"the audio could not be written to the disk: {media.disk_reason(err)}") from err
        rec = {"id": uuid.uuid4().hex, "input": inp, "channels": inp.channels, "rate": inp.rate, "device": inp.device, "tracks": body.tracks, "folder": folder,
               "files": files, "frames": 0, "waiting": [], "unwritten": None, "stored": {}, "lock": threading.Lock(), "stop": threading.Event(),
               "until": time.monotonic() + (WATCHED_SECONDS if body.watched else UNWATCHED_SECONDS)}

        def drainer() -> None:
            while not rec["stop"].wait(0.25):
                try:
                    _drain(rec, inp.drain())
                    rec["unwritten"] = None
                except OSError as err:
                    rec["unwritten"] = media.disk_reason(err)

        inp.start()
        rec["started"] = time.time()
        rec["thread"] = threading.Thread(target=drainer, name="formwav-capture-drain", daemon=True)
        rec["thread"].start()
        _rec["now"] = rec
        return {"take": rec["id"], "started": rec["started"], "device": inp.device, "channels": inp.channels, "rate": inp.rate}


@router.get("/record/levels")
def record_levels(take: str | None = None) -> dict:
    """What the take is doing: its channels' peaks, the frames it holds at this moment, why its input gives nothing more
    (`failed`) and why the disk does not take what it gives (`unwritten`)."""
    with _rec_lock:
        rec = _rec["now"]
        if rec is None or take not in (None, rec["id"]):
            return {"recording": False, "peaks": [], "captured": None, "failed": None, "unwritten": None}
        if take:
            rec["until"] = time.monotonic() + WATCHED_SECONDS
        inp = rec["input"]
        return {"recording": True, "peaks": inp.peaks(), "captured": inp.captured(), "failed": inp.failure(), "unwritten": rec["unwritten"]}


@router.post("/record/stop")
def record_stop(take: str | None = None, discard: bool = False) -> dict:
    """Ends the take: each track's channels become a float WAV in the media store, with the take's start (engine clock).
    Asked again for the same take it answers the same, or stores what an earlier try could not; `discard` drops it."""
    with _rec_lock:
        rec = _rec["now"]
        if rec is not None and take in (None, rec["id"]):
            _rec["now"] = None
            _ended[rec["id"]] = rec
        else:
            rec = _ended.get(take or "")
        if rec is None:
            raise HTTPException(409, "no native take is recording")
    if discard:
        _discard(rec)
        _ended.pop(rec["id"], None)
        return {"take": rec["id"], "started": rec["started"], "device": rec["device"], "rate": rec["rate"], "takes": []}
    return {"take": rec["id"], "started": rec["started"], "device": rec["device"], "rate": rec["rate"], "takes": _store(rec)}
