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
    found = formsync.analyse(clips, ["0"], decoder({str(n): str(o["media"]) for n, o in enumerate(takes)}), options).by_id()
    return [
        {"media": o["media"], "lag": round(-found[str(n)].offset, 7), "confidence": round(found[str(n)].confidence, 3), "aligned": found[str(n)].matched}
        for n, o in enumerate(others, 1)
    ]
