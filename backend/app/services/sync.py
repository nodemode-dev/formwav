"""Takes from different devices lined up by their sound (the comparison's Multitrack recording row: devices keep their
own clocks and land a few milliseconds apart, and a remote room's takes line up by a shared clock only to within the
network's round trip).

The search is formsync's (backend/vendor/formsync, installed by setup/formsync.py from the pin backend/formsync.json);
this module finds the library, reads the engine's media for it, and answers POST /api/media/sync. Whole sessions go
through services/line_up.py, which adds progress, cancel and the clock drift.
"""

import sys
from pathlib import Path

import numpy as np

from . import media
from .align import _decode

VENDOR = Path(__file__).resolve().parents[2] / "vendor"
WINDOW_RATES = (32000, 96000)
SHARP_SECONDS = 60.0


def library():
    """formsync itself: frozen into the desktop engine and the Android app, in backend/vendor in a checkout."""
    try:
        import formsync
    except ImportError:
        if not (VENDOR / "formsync" / "__init__.py").is_file():
            raise media.MediaError("the library that lines takes up by their sound is not installed; run python3 setup/formsync.py") from None
        sys.path.append(str(VENDOR))
        import formsync
    return formsync


def decoder(media_of: dict[str, str]):
    """formsync's reader over the engine's media: mono samples of a clip's file from `at` seconds into it."""
    from .tools import _wav_view

    views: dict[str, tuple | None] = {}

    def decode(clip_id: str, at: float, seconds: float, rate: int) -> np.ndarray:
        media_id = media_of[clip_id]
        if media_id not in views:
            try:
                views[media_id] = _wav_view(media_id)
            except (media.MediaError, OSError, ValueError):
                views[media_id] = None
        view = views[media_id]
        if view is None or view[1] != rate:
            return _decode(media_id, at, seconds, rate, 1)[:, 0].astype(np.float32)
        first = max(0, round(at * rate))
        return np.asarray(view[0][first : first + round(seconds * rate)], dtype=np.float32).mean(axis=1)

    return decode


def window_rate(media_id: str) -> int:
    """The rate the close comparison reads at: the media's own when it is an ordinary one, so nothing is resampled."""
    rate = int(media.media_info(media_id)["sampleRate"])
    return rate if WINDOW_RATES[0] <= rate <= WINDOW_RATES[1] else 48000


def _seconds_in(item: dict, seconds: float) -> float:
    try:
        info = media.media_info(str(item["media"]))
    except KeyError as err:
        raise media.MediaError("a take's media is not in the engine") from err
    return max(0.0, min(seconds, info["frames"] / info["sampleRate"] - float(item.get("in", 0.0))))


def sync(reference: dict, others: list[dict], rate: int = 48000, seconds: float = 120.0, max_lag: float | None = None) -> list[dict]:
    """Each other take's offset against the reference, from the stretch where both sound: each item names a media id and
    where its clip starts in that media (seconds); the answer is how far the other's clip must move (seconds, positive
    to the left: it ran late), with the match's strength and whether it is strong enough to act on."""
    formsync = library()
    takes = [reference, *others]
    clips = [formsync.Clip(str(n), 0.0, _seconds_in(o, seconds), float(o.get("in", 0.0))) for n, o in enumerate(takes)]
    options = formsync.Options(reach=max_lag, drift=False, rate=rate)
    decode = decoder({str(n): str(o["media"]) for n, o in enumerate(takes)})
    found = formsync.analyse(clips, ["0"], decode, options).by_id()
    out = []
    for clip, o in zip(clips[1:], others):
        match = found[clip.id]
        offset = match.offset + _sharpened(clips[0], clip, match.offset, decode, rate) if match.matched else 0.0
        out.append({"media": o["media"], "lag": round(-offset, 7), "confidence": round(match.confidence, 3), "aligned": match.matched})
    return out


def _sharpened(ref, other, offset: float, decode, rate: int) -> float:
    """What is left of the offset, in seconds: one cross-correlation with the phase transform over the shared stretch
    (up to a minute), its peak looked for within a millisecond and placed between samples by a parabola."""
    begin, end = max(0.0, offset), min(ref.duration, other.duration + offset)
    count = round(min(SHARP_SECONDS, end - begin) * rate)
    at, where = round((ref.source_in + begin) * rate), round((other.source_in + begin - offset) * rate)
    a, b = decode(ref.id, at / rate, count / rate, rate), decode(other.id, where / rate, count / rate, rate)
    n = min(len(a), len(b))
    if n < rate // 2:
        return 0.0
    size = 1 << (2 * n - 1).bit_length()
    cross = np.fft.rfft(a[:n] - a[:n].mean(), size) * np.conj(np.fft.rfft(b[:n] - b[:n].mean(), size))
    whole = np.fft.irfft(cross / (np.abs(cross) + 1e-12), size)
    lags = np.arange(-(rate // 1000), rate // 1000 + 1)
    values = whole[lags]
    i = int(np.argmax(values))
    if not 0 < i < len(values) - 1:
        return 0.0
    y0, y1, y2 = values[i - 1], values[i], values[i + 1]
    bend = y0 - 2 * y1 + y2
    peak = lags[i] + (0.5 * (y0 - y2) / bend if bend else 0.0)
    rounded = (at / rate - ref.source_in) - (where / rate - other.source_in)
    return float(rounded - offset + peak / rate)
