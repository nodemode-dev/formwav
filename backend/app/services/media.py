import errno
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
from functools import lru_cache
from pathlib import Path

from ..core.paths import media_dir

try:
    import formwav_dsp as core
except ImportError:
    core = None

MEDIA_ID = re.compile(r"^[0-9a-f]{64}$")
VIDEO_SUFFIX = re.compile(r"^\.[a-z0-9.]{1,12}\Z")
MAX_IMPORT_BYTES = int(os.environ.get("FORMWAV_MAX_IMPORT_MB", "16384")) * 1024 * 1024


class CoreMissing(RuntimeError):
    pass


class MediaError(ValueError):
    pass


def core_version() -> str | None:
    return getattr(core, "__version__", None) if core is not None else None


def _require_core():
    if core is None:
        raise CoreMissing("the audio core is not built; run ./formwav_oc_install")
    return core


def _replace(tmp: str, path: Path) -> None:
    for attempt in range(40):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if os.name != "nt" or attempt == 39:
                raise
            time.sleep(0.025)


def _write_atomic(path: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        _replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _check_id(media_id: str) -> None:
    if not MEDIA_ID.match(media_id):
        raise MediaError("a media id is 64 lowercase hex characters")


def import_wav(name: str, data: bytes, carried: dict | None = None) -> dict:
    """Stores a WAV; `carried` is what a session's own entry for it knows that the WAV itself does not say."""
    native = _require_core()
    try:
        probed = native.probe(data)
    except ValueError as err:
        raise MediaError(f"not a readable WAV file: {err}") from err
    media_id = hashlib.sha256(data).hexdigest()
    audio = media_dir() / f"{media_id}.wav"
    if not audio.exists():
        _write_atomic(audio, data)
    return _record(media_id, name, probed, _bwf_meta(io.BytesIO(data), probed[0]), carried)


def import_wav_file(name: str, path: Path, carried: dict | None = None) -> dict:
    """`import_wav` for a WAV on disk, which is moved into the store: read in blocks, never whole."""
    native = _require_core()
    try:
        probed = native.probe_file(str(path))
    except ValueError as err:
        raise MediaError(f"not a readable WAV file: {err}") from err
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        said = _bwf_meta(fh, probed[0])
        fh.seek(0)
        while block := fh.read(1 << 20):
            digest.update(block)
    media_id = digest.hexdigest()
    audio = media_dir() / f"{media_id}.wav"
    if not audio.exists():
        _move_in(path, audio)
    return _record(media_id, name, probed, said, carried)


def _move_in(path: Path, target: Path) -> None:
    with open(path, "rb+") as fh:
        os.fsync(fh.fileno())
    try:
        _replace(str(path), target)
    except OSError as err:
        if err.errno != errno.EXDEV:
            raise
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=".tmp-")
        os.close(fd)
        try:
            shutil.copyfile(path, tmp)
            _replace(tmp, target)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise


def _record(media_id: str, name: str, probed: tuple, said: dict, carried: dict | None) -> dict:
    rate, channels, frames, fmt = probed
    meta = media_dir() / f"{media_id}.json"
    try:
        old = json.loads(meta.read_bytes())
    except (OSError, ValueError):
        old = {}
    known = old if isinstance(old, dict) else {}
    info = {**_carried(carried), **known, "id": media_id, "name": name, "sampleRate": rate, "channels": channels, "frames": frames, "format": fmt, **said}
    if info != old:
        _write_atomic(meta, json.dumps(info).encode())
    return info


def _carried(entry: object) -> dict:
    if not isinstance(entry, dict):
        return {}
    out = {k: entry[k][:200] for k in ("tape", "scene", "take") if isinstance(entry.get(k), str)}
    if isinstance(entry.get("timecode"), (int, float)):
        out["timecode"] = entry["timecode"]
    if isinstance(entry.get("video"), str) and VIDEO_SUFFIX.match(entry["video"]):
        out["video"] = entry["video"]
    return out


def _bwf_meta(fh, rate: int) -> dict:
    """PT-31: a field recorder's broadcast WAV metadata: the bext chunk's TimeReference (samples since midnight, at
    byte 338 of the chunk) as `timecode` in seconds, and iXML's TAPE, SCENE and TAKE when present; {} for other WAVs."""
    import re

    out: dict = {}
    head = fh.read(12)
    if head[:4] not in (b"RIFF", b"RF64") or head[8:12] != b"WAVE":
        return out
    long = 0
    while len(chunk := fh.read(8)) == 8:
        cid, size = chunk[:4], int.from_bytes(chunk[4:], "little")
        if cid == b"data" and size == 0xFFFFFFFF:
            size = long
        body = fh.read(min(size, 1 << 20)) if cid in (b"bext", b"iXML", b"ds64") else b""
        if cid == b"ds64":
            long = int.from_bytes(body[8:16], "little")
        elif cid == b"bext" and len(body) >= 346 and rate > 0:
            out["timecode"] = int.from_bytes(body[338:346], "little") / rate
        elif cid == b"iXML":
            text = body.decode("utf-8", "replace")
            for tag, key in (("TAPE", "tape"), ("SCENE", "scene"), ("TAKE", "take")):
                hit = re.search(rf"<{tag}>([^<]*)</{tag}>", text)
                if hit and hit.group(1).strip():
                    out[key] = hit.group(1).strip()
        if cid == b"data" and size == 0:  # an unsized data chunk ends the walk
            break
        fh.seek(size + (size & 1) - len(body), 1)
    return out


#: Rates a new session may keep from its first file; anything else starts the session at 48 kHz.
STANDARD_RATES = (44100, 48000, 88200, 96000)


def _tool(name: str) -> str:
    import os
    import shutil

    exe = shutil.which(os.environ.get(f"FORMWAV_{name.upper()}", name))
    if not exe and sys.platform == "android":
        raise MediaError(f"{name} is not in this Android build of formwav yet, so only WAV files at the session's sample rate can be read here")
    if not exe:
        raise MediaError(f"{name} is needed to read this file; install it (macOS: brew install ffmpeg) or import a WAV at the session's sample rate")
    return exe


def _probe_stream(path: Path) -> tuple[int, int]:
    """Sample rate and channel count of the first audio stream in any file ffmpeg reads."""
    import subprocess

    done = subprocess.run(
        [_tool("ffprobe"), "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels", "-of", "json", str(path)],
        capture_output=True, text=True, timeout=120,
    )
    try:
        stream = json.loads(done.stdout or "{}").get("streams", [])[0]
        return int(stream["sample_rate"]), int(stream["channels"])
    except (IndexError, KeyError, ValueError) as err:
        raise MediaError("no audio stream found in this file") from err


def _has_video(path: Path) -> bool:
    """AP-02: whether a file carries a picture stream (an album cover attached to an audio file does not count)."""
    import subprocess

    done = subprocess.run(
        [_tool("ffprobe"), "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_type:stream_disposition=attached_pic", "-of", "json", str(path)],
        capture_output=True, text=True, timeout=120,
    )
    streams = json.loads(done.stdout or "{}").get("streams", [])
    return any(not (s.get("disposition") or {}).get("attached_pic") for s in streams)


def _transcode(src: Path, out: Path, rate: int, channels: int) -> Path:
    """Decodes `src` to 32-bit float WAV at `rate`: resampled with soxr (ffmpeg's own resampler if soxr is missing),
    mono kept mono, more than two channels downmixed to stereo. Output goes to a file, as a WAV header needs a seekable target."""
    import subprocess

    detail = ""
    for resampler in ("soxr:precision=28", "swr"):
        cmd = [_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(src), "-map", "0:a:0", "-vn",
               "-af", f"aresample={rate}:resampler={resampler}", "-ac", str(min(channels, 2)), "-c:a", "pcm_f32le", "-rf64", "auto", str(out)]
        done = subprocess.run(cmd, capture_output=True, timeout=3600)
        if done.returncode == 0 and out.exists() and out.stat().st_size > 44:
            return out
        detail = done.stderr.decode(errors="replace").strip()[-300:]
    raise MediaError(f"could not decode this file: {detail}")


def import_audio(name: str, data: bytes, rate: int | None = None) -> dict:
    """Imports any audio (or the audio of a video) at `rate`, the session's rate. With no session yet, a file at a
    standard rate keeps it and anything else becomes 48 kHz. A WAV already at the target rate is stored byte for byte."""
    _require_core()
    if len(data) > MAX_IMPORT_BYTES:
        raise MediaError(too_large(len(data)))
    fd, tmp = tempfile.mkstemp(dir=media_dir(), prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        return import_audio_file(name, Path(tmp), rate)
    finally:
        Path(tmp).unlink(missing_ok=True)


def too_large(size: int, most: int | None = None) -> str:
    return f"this file is {size / 2**30:.1f} GB; formwav imports files of up to {(most or MAX_IMPORT_BYTES) / 2**30:g} GB"


def disk_reason(err: OSError) -> str:
    return "the disk is full" if err.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", None)) else err.strerror or str(err)


def import_audio_file(name: str, path: Path, rate: int | None = None) -> dict:
    """`import_audio` for a file on disk, which it uses up."""
    native = _require_core()
    try:
        wav_rate = native.probe_file(str(path))[0]
        if (rate is None and wav_rate in STANDARD_RATES) or wav_rate == rate:
            return import_wav_file(name, path)
    except ValueError:
        pass
    suffix = "".join(c for c in Path(name).suffix[:12].lower() if c.isalnum() or c == ".") or ".mp4"
    with tempfile.TemporaryDirectory(dir=media_dir(), prefix=".tmp-") as tmp:
        src = Path(tmp) / ("source" + suffix)
        _replace(str(path), src)
        native_rate, channels = _probe_stream(src)
        target = rate or (native_rate if native_rate in STANDARD_RATES else 48000)
        with open(src, "rb") as fh:
            said = _bwf_meta(fh, native_rate)
        info = import_wav_file(name, _transcode(src, Path(tmp) / "decoded.wav", target, channels), said)
        if _has_video(src):
            # AP-02: the video kept beside its audio and named in the record, so the edited audio can be written back
            _move_in(src, media_dir() / f"{info['id']}.video{suffix}")
            info = {**info, "video": suffix}
            _write_atomic(media_dir() / f"{info['id']}.json", json.dumps(info).encode())
    return info


def resample_media(media_id: str, rate: int) -> dict:
    """A stored media file converted to `rate` (a new media id); the original is kept."""
    info = media_info(media_id)
    if info["sampleRate"] == rate:
        return info
    # PT-31: the transcode drops the bext and iXML chunks, so a recorder file's timecode and tape carry over here
    carried = {k: info[k] for k in ("timecode", "tape", "scene", "take") if k in info}
    with tempfile.TemporaryDirectory(dir=media_dir(), prefix=".tmp-") as tmp:
        return import_wav_file(info["name"], _transcode(media_dir() / f"{media_id}.wav", Path(tmp) / "resampled.wav", rate, int(info["channels"])), carried)


def list_media(query: str = "", limit: int = 100, offset: int = 0) -> dict:
    """The stored media, newest first, optionally only names containing `query` (case-insensitive): a page of their
    infos and the total, so a caller (the MCP server's agents) can pick a handle without knowing it already."""
    q = query.lower().strip()
    infos = []
    for path in media_dir().glob("*.json"):
        if not MEDIA_ID.match(path.stem):
            continue
        try:
            info = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if not q or q in str(info.get("name", "")).lower():
            infos.append((path.stat().st_mtime, info))
    infos.sort(key=lambda pair: pair[0], reverse=True)
    page = [info for _, info in infos[max(0, offset) : max(0, offset) + max(1, min(limit, 500))]]
    return {"total": len(infos), "offset": max(0, offset), "media": page}


def media_info(media_id: str) -> dict:
    _check_id(media_id)
    path = media_dir() / f"{media_id}.json"
    if not path.exists():
        raise KeyError(media_id)
    return json.loads(path.read_text())


@lru_cache(maxsize=8)
def _levels(media_id: str) -> tuple:
    native = _require_core()
    return tuple(native.peaks_file(str(media_dir() / f"{media_id}.wav")))


def peaks(media_id: str, samples_per_peak: int) -> tuple[int, int, int, bytes]:
    media_info(media_id)
    levels = _levels(media_id)
    if not levels:
        raise MediaError("the file has no audio frames")
    return next((level for level in levels if level[0] >= samples_per_peak), levels[-1])
