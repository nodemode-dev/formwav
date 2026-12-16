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
import struct  # noqa: E402
import tempfile  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402

from fastapi import HTTPException  # noqa: E402
from pydantic import BaseModel  # noqa: E402

_rec: dict = {"input": None}
_rec_lock = threading.Lock()


class RecordTrack(BaseModel):
    trackId: str
    channels: list[int]
    name: str = ""


class RecordStart(BaseModel):
    device: str | None = None
    rate: int = 48000
    deviceChannels: int | None = None  # the interface's width, as an I/O set-up names it; the most it offers when absent
    tracks: list[RecordTrack]


def _capture() -> object:
    core = _core()
    if core is None or not hasattr(core, "NativeInput"):
        raise HTTPException(501, "this engine was built without native capture")
    return core


def _drain(rec: dict, raw: bytes) -> None:
    """Interleaved frames from the device, split into each track's channels and appended to its file."""
    import numpy as np

    if not raw:
        return
    x = np.frombuffer(raw, dtype="<f4").reshape(-1, rec["channels"])
    for t in rec["tracks"]:
        rec["files"][t.trackId].write(np.ascontiguousarray(x[:, t.channels]).tobytes())


def _wav_f32(path: Path, channels: int, rate: int) -> bytes:
    data = path.read_bytes()
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 3, channels, rate, rate * 4 * channels, 4 * channels, 32)
    return header + b"data" + struct.pack("<I", len(data)) + data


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
    with _rec_lock:
        if _rec["input"] is not None:
            raise HTTPException(409, "a native take is already recording")
        try:
            inp = core.NativeInput(body.rate, body.device, body.deviceChannels)
        except ValueError as err:
            raise HTTPException(404, str(err)) from err
        need = max(c for t in body.tracks for c in t.channels) + 1
        if inp.channels < need:
            inp.close()
            raise HTTPException(422, f"{inp.device} has {inp.channels} channels; channel {need} was asked for")
        scratch = Path(tempfile.mkdtemp(prefix="formwav-capture-"))
        rec = {"input": inp, "channels": inp.channels, "rate": inp.rate, "device": inp.device, "tracks": body.tracks, "scratch": scratch,
               "files": {t.trackId: open(scratch / f"{t.trackId}.f32", "wb") for t in body.tracks}, "stop": threading.Event()}

        def drainer() -> None:
            while not rec["stop"].wait(0.25):
                _drain(rec, inp.drain())

        inp.start()
        rec["started"] = time.time()
        rec["thread"] = threading.Thread(target=drainer, name="formwav-capture-drain", daemon=True)
        rec["thread"].start()
        _rec.update(rec)
        return {"started": rec["started"], "device": inp.device, "channels": inp.channels, "rate": inp.rate}


@router.get("/record/levels")
def record_levels() -> dict:
    with _rec_lock:
        inp = _rec["input"]
        return {"recording": inp is not None, "peaks": inp.peaks() if inp is not None else []}


@router.post("/record/stop")
def record_stop() -> dict:
    """Ends the take: each track's channels become a float WAV in the media store, with the take's start (engine clock)."""
    with _rec_lock:
        rec = dict(_rec)
        if rec["input"] is None:
            raise HTTPException(409, "no native take is recording")
        _rec.clear()
        _rec["input"] = None
    rec["stop"].set()
    rec["thread"].join()
    inp = rec["input"]
    _drain(rec, inp.stop())
    inp.close()
    takes = []
    for t in rec["tracks"]:
        f = rec["files"][t.trackId]
        f.close()
        data = _wav_f32(Path(f.name), len(t.channels), rec["rate"])
        label = t.name or f"input {'+'.join(str(c + 1) for c in t.channels)}"
        takes.append({"trackId": t.trackId, "channels": t.channels, "media": media.import_wav(f"{label} (native take).wav", data)})
        Path(f.name).unlink(missing_ok=True)
    rec["scratch"].rmdir()
    return {"started": rec["started"], "device": rec["device"], "rate": rec["rate"], "takes": takes}
