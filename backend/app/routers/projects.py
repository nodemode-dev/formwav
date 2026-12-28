import asyncio
import re
from pathlib import Path
from urllib.parse import unquote

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import FileResponse, Response

from ..services import aup_project, media, projects

router = APIRouter()


@router.post("/projects/import-aup")
async def import_aup(request: Request) -> dict:
    data = await request.body()
    if not data:
        raise HTTPException(400, "the request carried no file")
    try:
        if data.startswith(b"SQLite format 3\x00"):  # AU-33: an .aup3 project
            return await asyncio.to_thread(aup_project.import_aup3, data, unquote(request.headers.get("x-filename", "Imported project.aup3")).rsplit("/", 1)[-1].rsplit(".", 1)[0])
        return await asyncio.to_thread(aup_project.import_aup_zip, data)
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/projects/import-omf")
async def import_omf(request: Request) -> dict:
    """R11: an OMF 2 file's timeline as tracks of clips (services/omf.py), its audio from its own media data, or, for an
    .omf whose audio lives beside it, from a zip of the .omf and those files."""
    data = await request.body()
    if not data:
        raise HTTPException(400, "the request carried no file")
    return await asyncio.to_thread(_omf_session, data)


def _omf_session(data: bytes) -> dict:
    import io
    import zipfile

    from ..services import omf

    beside: dict[str, bytes] = {}
    if data[:2] == b"PK":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                names = [n for n in z.namelist() if not n.endswith("/") and "__MACOSX" not in n]
                first = next((n for n in names if n.lower().endswith(".omf")), None)
                if first is None:
                    raise HTTPException(422, "the zip holds no .omf file")
                beside = {n: z.read(n) for n in names if n != first and n.lower().rsplit(".", 1)[-1] in ("wav", "aif", "aiff")}
                data = z.read(first)
        except zipfile.BadZipFile as err:
            raise HTTPException(422, "the zip could not be read") from err
    try:
        return omf.import_omf(data, beside)
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/projects/import-aaf")
async def import_aaf(request: Request) -> dict:
    """PT-30: an AAF's timeline as tracks of clips, its embedded audio imported (services/aaf.py)."""
    from ..services import aaf

    data = await request.body()
    if not data:
        raise HTTPException(400, "the request carried no file")
    try:
        return await asyncio.to_thread(aaf.import_aaf, data)
    except media.MediaError as err:
        raise HTTPException(422, str(err)) from err


@router.post("/projects/conform")
def conform_edit(payload: dict = Body(...)) -> dict:
    """PT-31: {"edl", "media": [ids], "fps", "split", "rate"}: the edit's audio events built from the recorder files
    (services/conform.py)."""
    from ..services import conform

    try:
        return conform.conform(str(payload.get("edl", "")), [str(m) for m in payload.get("media") or []], float(payload.get("fps", 25)), bool(payload.get("split")), int(payload.get("rate", 48000)))
    except (media.MediaError, ValueError, TypeError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/projects/export-aaf")
def export_aaf(document: dict = Body(...)) -> Response:
    """PT-30: the session's timeline as an AAF with its audio embedded."""
    from ..services import aaf

    try:
        data = aaf.export_aaf(document)
    except (media.MediaError, KeyError) as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=data, media_type="application/octet-stream", headers={"Content-Disposition": 'attachment; filename="formwav-session.aaf"'})


@router.post("/projects/export-omf")
def export_omf(document: dict = Body(...)) -> Response:
    """R11: the session's timeline as an OMF 2 file with its audio embedded, a mono track per channel (services/omf.py)."""
    from ..services import omf

    try:
        data = omf.export_omf(document)
    except (media.MediaError, KeyError) as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=data, media_type="application/octet-stream", headers={"Content-Disposition": 'attachment; filename="formwav-session.omf"'})


@router.post("/projects/export-otio")
def export_otio(document: dict = Body(...), name: str = "formwav session") -> Response:
    """PLAN_v14 W4: the session's timeline as OpenTimelineIO, an .otioz bundle with the clips' audio (services/otio.py)."""
    from ..services import otio

    try:
        data = otio.export_otioz(document, name)
    except (media.MediaError, KeyError, ValueError) as err:
        raise HTTPException(422, str(err)) from err
    return Response(content=data, media_type="application/zip", headers={"Content-Disposition": 'attachment; filename="formwav-session.otioz"'})


def _autosave_file(run: str = "session") -> Path:
    from ..core.paths import data_dir

    if not re.fullmatch(r"[A-Za-z0-9]{1,64}", run):
        raise HTTPException(400, "an autosave is named by letters and digits")
    folder = data_dir() / "autosave"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{run}.json"


@router.put("/autosave")
def put_autosave(body: dict = Body(...), run: str = "session") -> dict:
    """PLAN_v14 W4: the open session's latest unsaved state, kept by the window every half minute while it has unsaved
    changes, written whole to a temporary file and renamed so a crash mid-write leaves the last good copy. Each start of
    the page keeps its own (`run`), so new work never replaces what an earlier one left."""
    import json
    import os
    import time

    doc = body.get("document")
    if not isinstance(doc, dict) or not isinstance(doc.get("tracks"), list):
        raise HTTPException(400, "document must be a session")
    path = _autosave_file(run)
    tmp = path.with_suffix(".tmp")
    record = {"name": str(body.get("name") or "Untitled session")[:200], "savedAt": time.time(), "file": body.get("file"), "document": doc}
    tmp.write_text(json.dumps(record))
    os.replace(tmp, path)
    return {"savedAt": record["savedAt"]}


def _autosaves(run: str | None) -> list[Path]:
    return [_autosave_file(run)] if run else list(_autosave_file().parent.glob("*.json"))


@router.get("/autosave")
def get_autosave(full: bool = False, run: str | None = None) -> dict:
    """The newest autosave kept, or the one of `run`, and in "kept" the summary of each, newest first."""
    import json

    found = []
    for path in _autosaves(run):
        try:
            record = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        doc = record.get("document") or {}
        found.append(({"run": path.stem, "name": record.get("name"), "savedAt": record.get("savedAt"), "tracks": len(doc.get("tracks") or []), "clips": sum(len(t.get("clips") or []) for t in doc.get("tracks") or [])}, record))
    if not found:
        return {"exists": False}
    found.sort(key=lambda f: f[0]["savedAt"] or 0, reverse=True)
    newest, record = found[0]
    summary = {"exists": True, **newest, "kept": [kept for kept, _ in found]}
    return {**summary, "file": record.get("file"), "document": record.get("document") or {}} if full else summary


@router.delete("/autosave")
def delete_autosave(run: str | None = None) -> dict:
    for path in _autosaves(run):
        path.unlink(missing_ok=True)
    return {"ok": True}


@router.get("/projects")
def list_projects() -> list[dict]:
    return projects.list_projects()


@router.put("/projects/{name}")
def save_project(name: str, document: dict = Body(...), base: int | None = None) -> dict:
    try:
        return projects.save(name, document, base)
    except projects.RevisionConflict as err:
        message = (
            "a saved session with that name already exists"
            if base == 0
            else "the session was saved elsewhere since this copy was opened or saved"
        )
        raise HTTPException(409, {"message": message, "revision": err.current}) from err
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    except OSError as err:
        raise HTTPException(400, f"the file could not be written ({err.strerror or err})") from err


@router.post("/projects/clips-file")
def clips_file(group: dict = Body(...)) -> Response:
    """PLAN_v13 S13: clips and their media as a .fwclips file (services/projects.pack_clips)."""
    try:
        data = projects.pack_clips(group)
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    return Response(data, media_type="application/zip", headers={"Content-Disposition": 'attachment; filename="clips.fwclips"'})


@router.post("/projects/clips-file/open")
async def open_clips_file(request: Request) -> dict:
    """A .fwclips file read back: its media brought in, its clips returned track by track."""
    try:
        return await asyncio.to_thread(projects.unpack_clips, await request.body())
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    except (media.CoreMissing, media.MediaError) as err:
        raise HTTPException(422, str(err)) from err


@router.post("/projects/demo")
def demo_session(rate: int = 48000) -> dict:
    """PLAN_v13 S12: the demo session made in code (services/demo.py), its media written to the engine."""
    from ..services import demo

    if rate not in (44100, 48000, 88200, 96000):
        raise HTTPException(400, "the demo is made at 44100, 48000, 88200 or 96000 Hz")
    try:
        return {"name": "Demo", "document": demo.build(rate)}
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err


@router.post("/projects/open-file")
def open_project_file(body: dict = Body(...)) -> dict:
    try:
        return projects.open_file(str(body.get("path", "")))
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except (projects.ProjectError, media.MediaError) as err:
        raise HTTPException(400, str(err)) from err
    except OSError as err:
        raise HTTPException(400, f"the file could not be read ({err.strerror or err})") from err


@router.post("/projects/save-file")
def save_project_file(body: dict = Body(...)) -> dict:
    """{"path", "stamp", "document"}: the session saved to the .fmw it was opened from (projects.save_file); 409 with
    the file's present stamp when it has changed since."""
    try:
        return projects.save_file(str(body.get("path", "")), body.get("document"), str(body.get("stamp", "")))
    except projects.FileChanged as err:
        raise HTTPException(409, {"message": str(err), "stamp": err.stamp}) from err
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    except OSError as err:
        raise HTTPException(400, f"the file could not be written ({err.strerror or err})") from err


@router.post("/projects/upload")
async def upload_project(request: Request) -> dict:
    """A .fmw sent by the interface (picked or dropped in the browser), streamed to disk as it arrives and put among
    the sessions (projects.adopt); its name, which the interface then opens the way it opens any saved session."""
    import uuid

    title = Path(unquote(request.headers.get("x-filename", "Session.fmw"))).name
    if not title.lower().endswith(".fmw"):
        raise HTTPException(400, "send a .fmw session file")
    part = projects.projects_dir() / f".upload-{uuid.uuid4().hex}.part"
    try:
        with open(part, "wb") as out:
            async for block in request.stream():
                out.write(block)
        if part.stat().st_size == 0:
            raise HTTPException(400, "the file arrived empty")
        name = await asyncio.to_thread(projects.adopt, part, Path(title).stem, move=True)
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    finally:
        part.unlink(missing_ok=True)
    return {"name": name}


@router.get("/projects/{name}")
def open_project(name: str) -> dict:
    try:
        return projects.open_project(name)
    except KeyError as err:
        raise HTTPException(404, "no saved session with that name") from err
    except media.CoreMissing as err:
        raise HTTPException(503, str(err)) from err
    except (projects.ProjectError, media.MediaError) as err:
        raise HTTPException(400, str(err)) from err


@router.get("/projects/{name}/thumbnail.png")
def project_thumbnail(name: str) -> Response:
    try:
        return Response(projects.thumbnail(name), media_type="image/png", headers={"Cache-Control": "no-cache"})
    except KeyError as err:
        raise HTTPException(404, "that saved session has no thumbnail") from err
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err


@router.get("/projects/{name}/file")
def project_file(name: str) -> FileResponse:
    try:
        path = projects.file_path(name)
    except KeyError as err:
        raise HTTPException(404, "no saved session with that name") from err
    except projects.ProjectError as err:
        raise HTTPException(400, str(err)) from err
    return FileResponse(path, media_type="application/octet-stream", filename=path.name)
