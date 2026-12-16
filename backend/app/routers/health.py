import os
import sys
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import PlainTextResponse

from ..core.version import VERSION
from ..services.media import core_version

router = APIRouter()

NOTICES_NAME = "THIRD-PARTY-NOTICES.txt"
NOTICES_CAP = 16 * 1024 * 1024


@router.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "name": "formwav", "version": VERSION, "core": core_version() or "missing"}


def notices_path() -> Path:
    """The third-party notices: the Android app's (FORMWAV_NOTICES), frozen into the desktop engine (the build scripts
    add the file), else the checkout's."""
    if os.environ.get("FORMWAV_NOTICES"):
        return Path(os.environ["FORMWAV_NOTICES"])
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))) / NOTICES_NAME
    return Path(__file__).resolve().parents[3] / NOTICES_NAME


@router.get("/notices", response_class=PlainTextResponse)
def notices() -> PlainTextResponse:
    """THIRD-PARTY-NOTICES.txt for Preferences > About; 404 when this build has none, never a made-up text."""
    try:
        with notices_path().open(encoding="utf-8") as handle:
            text = handle.read(NOTICES_CAP + 1)
    except OSError:
        raise HTTPException(404, detail="The third-party notices are not in this build") from None
    if len(text) > NOTICES_CAP:
        raise HTTPException(500, detail="The third-party notices file is larger than expected")
    return PlainTextResponse(text, headers={"Cache-Control": "no-store"})
