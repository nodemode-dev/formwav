"""Lining clips up by their sound as a job the window can watch and stop: formsync finds where each clip belongs and how
its recorder's clock ran, then a take whose clock drifted is resampled into new media, its own file kept as it was. The
job changes no session: its report says where each clip goes and which media it takes, and the window does that as one
undo step."""

import json
import logging
import subprocess
import tempfile
import threading
import uuid
from collections import OrderedDict
from fractions import Fraction
from pathlib import Path

from . import media, sync

KEPT = 8
DRIFT_SLIP = 2e-4
MOST_PPM = 1000.0
AGAIN_REACH = 0.25
MOST_CLIPS = 2000
SURE = 0.65
UNSURE = ("loudness-only", "repeats", "through")
RESAMPLERS = (("soxr:precision=28", 50_000_000), ("swr:filter_size=64:linear_interp=1:cutoff=0.97", 1_000_000))

logger = logging.getLogger("formwav")
_jobs: OrderedDict[str, "Job"] = OrderedDict()
_lock = threading.Lock()


class LineUpError(ValueError):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status


class Job:
    def __init__(self, clips: list[dict], reference: list[str], drift: bool) -> None:
        self.id = uuid.uuid4().hex
        self.clips, self.reference, self.drift = clips, reference, drift
        self.state, self.phase, self.progress = "running", "listening", 0.0
        self.error: str | None = None
        self.items: list[dict] = []
        self.stop = threading.Event()

    def view(self) -> dict:
        return {"id": self.id, "state": self.state, "phase": self.phase, "progress": round(self.progress, 4), "error": self.error, "items": self.items}


def start(body: dict) -> dict:
    try:
        clips = [
            {"id": str(c["id"]), "media": str(c["media"]), "start": float(c["start"]), "length": float(c["length"]), "in": float(c.get("in", 0.0)), "fixed": bool(c.get("fixed"))}
            for c in body["clips"]
        ]
        reference = [str(x) for x in body["reference"]]
    except (KeyError, TypeError, ValueError) as err:
        raise LineUpError(422, "send clips, each with an id, media, start, length and in, and the reference clips' ids") from err
    ids = [c["id"] for c in clips]
    if not reference or not set(reference) <= set(ids) or len(set(ids)) != len(ids) or len(ids) == len(set(reference)):
        raise LineUpError(422, "name at least one reference clip and one other clip, each id once")
    if len(clips) > MOST_CLIPS:
        raise LineUpError(422, f"at most {MOST_CLIPS} clips at a time")
    if any(not (c["length"] > 0 and c["start"] >= 0 and c["in"] >= 0) for c in clips):
        raise LineUpError(422, "a clip's length must be above zero and its start and in not below it")
    for c in clips:
        try:
            media.media_info(c["media"])
        except (KeyError, media.MediaError) as err:
            raise LineUpError(404, "a clip's media is not in the engine") from err
    try:
        sync.library()
    except media.MediaError as err:
        raise LineUpError(503, str(err)) from err
    job = Job(clips, reference, bool(body.get("drift", True)))
    with _lock:
        _jobs[job.id] = job
        for old in [k for k, j in _jobs.items() if j.state != "running"][: max(0, len(_jobs) - KEPT)]:
            del _jobs[old]
    threading.Thread(target=_run, args=(job,), name="formwav-line-up", daemon=True).start()
    return job.view()


def _job(job_id: str) -> Job:
    with _lock:
        if job_id not in _jobs:
            raise LineUpError(404, "there is no such job; it may have ended a while ago")
        return _jobs[job_id]


def status(job_id: str) -> dict:
    return _job(job_id).view()


def cancel(job_id: str) -> dict:
    job = _job(job_id)
    job.stop.set()
    return job.view()


def _run(job: Job) -> None:
    formsync = sync.library()
    try:
        job.items = _work(job, formsync)
        job.progress, job.state = 1.0, "done"
    except formsync.Cancelled:
        job.items, job.state = [], "cancelled"
    except Exception as err:
        job.items, job.state = [], "failed"
        job.error = str(err) or type(err).__name__


def _work(job: Job, formsync) -> list[dict]:
    by_id = {c["id"]: c for c in job.clips}
    share = 0.8 if job.drift else 1.0

    def progress(fraction: float, *_words) -> None:
        job.progress = max(job.progress, share * min(1.0, max(0.0, float(fraction))))

    report = formsync.analyse(
        [formsync.Clip(c["id"], c["start"], c["length"], c["in"]) for c in job.clips],
        job.reference,
        sync.decoder({c["id"]: c["media"] for c in job.clips}),
        formsync.Options(drift=job.drift, rate=sync.window_rate(by_id[job.reference[0]]["media"])),
        progress=progress,
        cancelled=job.stop.is_set,
    )
    matches = [m for m in report.items if m.id not in job.reference]
    clocks = _clocks(matches, by_id) if job.drift else {}
    wanted = {by_id[m.id]["media"] for m in matches if _sure(m) and not by_id[m.id]["fixed"] and by_id[m.id]["media"] in clocks}
    slipping = {k for k in wanted if any(_slip(clocks[k], c) >= DRIFT_SLIP for c in job.clips if c["media"] == k)}
    job.phase = "correcting" if slipping else "finishing"
    made: dict[str, dict] = {}
    for n, media_id in enumerate(sorted(slipping)):
        if job.stop.is_set():
            raise formsync.Cancelled()
        try:
            made[media_id] = correct(media_id, clocks[media_id], job.stop)
        except (media.MediaError, OSError) as err:
            logger.warning("the clock of %s was left as it is: %s", media_id[:12], err)
        job.progress = share + (1 - share) * (n + 1) / len(slipping)
    if job.stop.is_set():
        raise formsync.Cancelled()
    moved = {m.id: m.offset for m in matches}
    moved.update(_again(job, formsync, matches, by_id, clocks, made))
    return [_item(m, by_id[m.id], moved[m.id], clocks.get(by_id[m.id]["media"]), made) for m in matches]


def _doubtful(m) -> bool:
    return m.matched and (m.confidence < SURE or m.reason in UNSURE)


def _sure(m) -> bool:
    return m.matched and not _doubtful(m)


def _slip(ppm: float, clip: dict) -> float:
    return abs(ppm) * 1e-6 * clip["length"]


def _again(job: Job, formsync, matches: list, by_id: dict[str, dict], clocks: dict[str, float], made: dict[str, dict]) -> dict[str, float]:
    """A clip corrected by a clock measured on another clip of its file is placed once more, on its corrected sound: its
    own offset was measured with the drift still in it, or with a slightly different one."""
    found: dict[str, float] = {}
    fixed = [formsync.Clip(c["id"], c["start"], c["length"], c["in"]) for c in job.clips if c["id"] in job.reference]
    names = {c["id"]: c["media"] for c in job.clips}
    for m in matches:
        clip = by_id[m.id]
        if not _sure(m) or clip["fixed"] or clip["media"] not in made:
            continue
        clock = clocks[clip["media"]]
        if m.drift_ppm is not None and _slip(m.drift_ppm - clock, clip) < DRIFT_SLIP:
            continue
        speed = 1 + clock * 1e-6
        place = formsync.Clip(m.id, clip["start"] + m.offset, clip["length"] / speed, clip["in"] / speed)
        read = sync.decoder({**names, m.id: made[clip["media"]]["id"]})
        options = formsync.Options(reach=AGAIN_REACH, drift=False, rate=sync.window_rate(clip["media"]))
        again = formsync.analyse([*fixed, place], job.reference, read, options, cancelled=job.stop.is_set).by_id()[m.id]
        if again.matched:
            found[m.id] = m.offset + again.offset
    return found


def _clocks(matches: list, by_id: dict[str, dict]) -> dict[str, float]:
    """One clock per file: a recording cut into several clips ran on one clock, measured best on its longest clip."""
    longest: dict[str, tuple[float, float]] = {}
    for m in matches:
        clip = by_id[m.id]
        if _sure(m) and m.drift_ppm is not None and abs(m.drift_ppm) <= MOST_PPM and clip["length"] > longest.get(clip["media"], (0.0, 0.0))[0]:
            longest[clip["media"]] = (clip["length"], m.drift_ppm)
    return {media_id: ppm for media_id, (_, ppm) in longest.items()}


def _item(m, clip: dict, offset: float, clock: float | None, made: dict[str, dict]) -> dict:
    new = made.get(clip["media"]) if _sure(m) and not clip["fixed"] else None
    if new is None and m.matched and m.drift_ppm is not None:
        offset += clip["length"] / 2 * (1 / (1 + m.drift_ppm * 1e-6) - 1)
    return {
        "id": m.id,
        "matched": m.matched,
        "offset": round(offset, 7) if m.matched else 0.0,
        "start": round(clip["start"] + offset, 7) if m.matched else clip["start"],
        "confidence": round(m.confidence, 3),
        "doubtful": _doubtful(m),
        "driftPpm": None if clock is None or not m.matched else round(clock, 2),
        "media": new,
        "reason": m.reason,
        "say": sync.library().REASONS.get(m.reason, m.reason),
    }


def correct(media_id: str, ppm: float, stop: threading.Event | None = None) -> dict:
    """A recording whose clock ran `ppm` fast (slow below zero) read at its true speed, as new media at the same rate."""
    info = media.media_info(media_id)
    rate = int(info["sampleRate"])
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "corrected.wav"
        detail = ""
        for resampler, finest in RESAMPLERS:
            ratio = Fraction(1 / (1 + ppm * 1e-6)).limit_denominator(finest)
            scale = max(1, -(-rate // ratio.denominator))
            read, written = ratio.denominator * scale, ratio.numerator * scale
            command = [media._tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(media.media_dir() / f"{media_id}.wav"), "-map", "0:a:0", "-vn",
                       "-af", f"asetrate={read},aresample={written}:resampler={resampler},asetrate={rate}", "-c:a", "pcm_f32le", "-rf64", "auto", str(out)]
            detail = _ffmpeg(command, stop)
            if not detail and out.exists() and out.stat().st_size > 44:
                break
        else:
            raise media.MediaError(f"the clock drift could not be corrected: {detail}")
        made = media.import_wav(info["name"], out.read_bytes())
    carried = {k: info[k] for k in ("timecode", "tape", "scene", "take", "credit") if k in info and k not in made}
    if carried:
        made = {**made, **carried}
        media._write_atomic(media.media_dir() / f"{made['id']}.json", json.dumps(made).encode())
    return made


def _ffmpeg(command: list[str], stop: threading.Event | None) -> str:
    with tempfile.TemporaryFile() as errors, subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=errors) as running:
        while True:
            try:
                code = running.wait(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                if stop is not None and stop.is_set():
                    running.kill()
                    running.wait()
                    raise sync.library().Cancelled() from None
        errors.seek(0)
        return "" if code == 0 else errors.read().decode(errors="replace").strip()[-300:] or f"ffmpeg ended with {code}"
