import io
import shutil
import subprocess
import tempfile
import wave

import numpy as np
import pytest

from app.services import aup_project

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="needs ffmpeg and ffprobe")


def _wav(frames: int = 800) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(np.tile(np.array([1000, -1000], dtype="<i2"), frames).tobytes())
    return out.getvalue()


def test_an_aliased_file_is_read_from_a_closed_file_other_programs_can_open(monkeypatch):
    seen = []
    real_run = subprocess.run

    def run(cmd, *args, **kwargs):
        with open(cmd[-1] if cmd[-1] != "-" else cmd[cmd.index("-i") + 1], "rb") as other:
            seen.append(len(other.read()))
        return real_run(cmd, *args, **kwargs)

    def refuse(*args, **kwargs):
        raise AssertionError("a delete-on-close temporary file cannot be opened by another program on every system")

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(tempfile, "NamedTemporaryFile", refuse)
    data = _wav()
    reader = aup_project._Aliases({"take.wav": data})
    left = reader.read("C:\\Audio\\take.wav", 10, 100, 0)
    right = reader.read("/elsewhere/take.wav", 10, 100, 1)
    assert seen == [len(data), len(data)]
    assert left.shape == (100,) and np.allclose(left, 1000 / 32768, atol=1e-4)
    assert np.allclose(right, -1000 / 32768, atol=1e-4)
