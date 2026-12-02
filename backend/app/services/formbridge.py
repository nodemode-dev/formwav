"""ComfyUI through the FormBridge pack (Comfy-FormBridge-Suite, contract 1), for sound to picture: the session's picture
(the whole movie, or the frame at a time for a picture slot) is sent to the person's own ComfyUI server, one of the
pack's workflows runs on it there, and what comes back is kept as a new picture (frames joined into a movie) or as text
for a caption. The window then makes it the session's picture with set-picture, so Undo takes it back.

The address is kept in formbridge.json in the data folder. Nothing but the picture goes to that address; no redirect is
followed and no system proxy is used. The pack's routes are the only ones called. A run is kept in memory only."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

from ..core.paths import data_dir
from ..core.version import VERSION
from . import media, picture

DEFAULT_BASE = "http://127.0.0.1:8188"
PREFIX = "/formbridge/v1"
PACK = "Comfy-FormBridge-Suite"
CLIENT_ID = "formwav-" + uuid.uuid4().hex[:16]
STATUS_SECONDS = 5
TRANSFER_SECONDS = 600
POLL_SECONDS = 1.5
STILL_SLOTS = {"image", "mask"}
MOVIE_SLOTS = {"movie", "video", "media"}
KEPT_RUNS = 20
NOT_INSTALLED = (
    f"The {PACK} pack does not answer at {{base}}. Put it in ComfyUI's custom_nodes folder, install its requirements "
    "with ComfyUI's own Python, restart ComfyUI, then press Check again."
)

_lock = threading.Lock()
_runs: dict[str, dict] = {}


class BridgeError(Exception):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


def _store() -> Path:
    return data_dir() / "formbridge.json"


def normalize_base(base: str) -> str:
    try:
        parts = urllib.parse.urlsplit((base or "").strip())
        host, port = parts.hostname, parts.port
    except ValueError as err:
        raise BridgeError("Give ComfyUI's address, such as http://127.0.0.1:8188", 422) from err
    if parts.scheme not in ("http", "https") or not host or parts.username or parts.password or parts.query or parts.fragment:
        raise BridgeError("Give ComfyUI's address, such as http://127.0.0.1:8188", 422)
    shown = f"[{host}]" if ":" in host else host
    return f"{parts.scheme}://{shown}" + (f":{port}" if port is not None else "") + parts.path.rstrip("/")


def settings() -> dict:
    try:
        base = json.loads(_store().read_text(encoding="utf-8")).get("base")
    except (OSError, ValueError, AttributeError):
        base = None
    return {"base": str(base or DEFAULT_BASE), "default": DEFAULT_BASE}


def save(base: str) -> dict:
    media._write_atomic(_store(), json.dumps({"base": normalize_base(base)}).encode())
    return settings()


def _client(seconds: float) -> httpx.Client:
    return httpx.Client(timeout=seconds, follow_redirects=False, trust_env=False)


def _headers(json_body: bool = False) -> dict:
    headers = {"X-FormBridge-Contract": "1", "X-FormBridge-Client": f"formwav/{VERSION}", "Accept": "application/json"}
    if json_body:
        headers["Content-Type"] = "application/json"
    return headers


def _answer(response: httpx.Response, base: str) -> dict:
    if response.status_code in (404, 405) and "error" not in response.text[:200]:
        raise BridgeError(NOT_INSTALLED.format(base=base), 404)
    try:
        body = response.json()
    except ValueError:
        body = {}
    if response.status_code >= 400:
        err = body.get("error") if isinstance(body, dict) else None
        message = err.get("message") if isinstance(err, dict) else None
        status = response.status_code if response.status_code in (400, 404, 409, 413, 422) else 502
        raise BridgeError(message or f"ComfyUI answered with status {response.status_code}.", status)
    return body if isinstance(body, dict) else {}


def call(method: str, path: str, base: str | None = None, body: dict | None = None, seconds: float = STATUS_SECONDS) -> dict:
    root = normalize_base(base or settings()["base"])
    try:
        with _client(seconds) as client:
            response = client.request(method, root + PREFIX + path, json=body, headers=_headers(body is not None))
    except httpx.HTTPError as err:
        raise BridgeError(f"Nothing answers at {root}: start ComfyUI there, or set its address.") from err
    return _answer(response, root)


def handshake() -> dict:
    try:
        found = call("GET", "/handshake")
    except BridgeError as err:
        return {"ok": False, "message": str(err)}
    comfy = found.get("comfyui") or {}
    out = {"ok": True, "pack": found.get("pack"), "comfyui": comfy, "device": found.get("device"), "message": ""}
    if 1 not in (found.get("contract") or []):
        out.update(ok=False, message="This ComfyUI's FormBridge pack does not serve contract 1. Update the pack.")
    elif not comfy.get("supported"):
        wanted = comfy.get("minimum") or "a newer version"
        out.update(ok=False, message=f"ComfyUI {comfy.get('version') or ''} is too old for the pack; update it to {wanted} or later.")
    return out


def _quoted(workflow: str) -> str:
    return urllib.parse.quote(workflow, safe=".")


def _fits(entry: dict) -> tuple[bool, list[str]]:
    """Whether the picture alone can fill the workflow: its required slots are picture, movie or text slots (not a
    mask), and it gives moving pictures or text back. The other required slots are named."""
    others = [s.get("name") for s in entry.get("slots") or [] if s.get("required") and s.get("type") not in STILL_SLOTS | MOVIE_SLOTS | {"text"}]
    if any(s.get("type") == "mask" and s.get("required") for s in entry.get("slots") or []):
        others.append("mask")
    gives = {o.get("kind") for o in entry.get("outputs") or []}
    media_slots = [s for s in entry.get("slots") or [] if s.get("type") in STILL_SLOTS | MOVIE_SLOTS]
    return bool(media_slots) and not others and bool(gives & {"frames", "movie", "text"}), [str(n) for n in others]


def workflows() -> list[dict]:
    listed = [w for w in call("GET", "/workflows").get("workflows") or [] if isinstance(w, dict)]

    def with_readiness(entry: dict) -> dict:
        try:
            ready = call("GET", f"/workflows/{_quoted(str(entry.get('id')))}/readiness")
        except BridgeError:
            ready = {"ready": False}
        missing = [f"{m.get('file')} in {m.get('place') or m.get('folder')}" for m in ready.get("models") or [] if not m.get("present")]
        missing += [f"the {p.get('name')} node pack" for p in ready.get("packs") or [] if not p.get("present")]
        missing += [f"the {n.get('class')} node" for n in ready.get("nodes") or [] if not n.get("present")]
        fits, needs = _fits(entry)
        text = [s.get("name") for s in entry.get("slots") or [] if s.get("type") == "text"]
        return {
            "id": entry.get("id"),
            "title": entry.get("title"),
            "description": entry.get("description"),
            "media": entry.get("media"),
            "ready": bool(ready.get("ready")),
            "missing": missing,
            "fits": fits,
            "needs": needs,
            "prompt": text[0] if text else None,
        }

    with ThreadPoolExecutor(max_workers=6) as pool:
        return list(pool.map(with_readiness, listed))


def _frame(movie: Path, at: float, dest: Path) -> Path:
    command = [media._tool("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-ss", f"{max(0.0, at):.3f}", "-i", str(movie)]
    done = subprocess.run([*command, "-frames:v", "1", str(dest)], capture_output=True, text=True, timeout=120, check=False)
    if done.returncode or not dest.is_file():
        raise BridgeError("could not take a frame from the picture: " + (done.stderr or "").strip()[-300:], 500)
    return dest


def _upload(root: str, kind: str, path: Path) -> str:
    with _client(TRANSFER_SECONDS) as client, open(path, "rb") as fh:
        response = client.post(
            root + PREFIX + "/inputs",
            data={"kind": kind},
            files={"files": (path.name, fh)},
            headers={k: v for k, v in _headers().items() if k != "Accept"},
        )
    return str((_answer(response, root).get("input") or {}).get("id") or "")


def _download(root: str, file_id: str, dest: Path) -> Path:
    url = root + PREFIX + f"/files/{urllib.parse.quote(file_id)}"
    with _client(TRANSFER_SECONDS) as client, client.stream("GET", url, headers=_headers()) as response:
        if response.status_code >= 400:
            response.read()
            _answer(response, root)
        with open(dest, "wb") as fh:
            fh.writelines(response.iter_bytes(1 << 20))
    return dest


def _join(frames: list[Path], fps: float, dest: Path) -> Path:
    folder = frames[0].parent
    for index, frame in enumerate(frames):
        frame.rename(folder / f"{index:06d}{frame.suffix}")
    pattern = str(folder / f"%06d{frames[0].suffix}")
    command = [media._tool("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-framerate", f"{fps:g}", "-start_number", "0"]
    command += ["-i", pattern, "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", str(dest)]
    done = subprocess.run(command, capture_output=True, text=True, timeout=3600, check=False)
    if done.returncode or not dest.is_file():
        raise BridgeError("ffmpeg could not join the result frames into a movie: " + (done.stderr or "").strip()[-300:], 500)
    return dest


def _land(root: str, job: dict, source: dict, folder: Path, workflow: str) -> dict:
    outputs = [o for o in job.get("outputs") or [] if o.get("files")]
    caption = next((o for o in outputs if o.get("kind") == "text"), None)
    shot = next((o for o in outputs if o.get("kind") == "frames" and o.get("name") not in ("layer", "preview")), None)
    shot = shot or next((o for o in outputs if o.get("kind") == "movie"), None)
    out: dict = {"cached": bool(job.get("cached"))}
    if caption:
        got = _download(root, caption["files"][0]["file_id"], folder / "caption.txt")
        out["caption"] = got.read_text(encoding="utf-8", errors="replace").strip()
    if shot:
        files = shot["files"]
        got = [_download(root, f["file_id"], folder / f"{i:06d}{Path(str(f.get('name') or '')).suffix or '.png'}") for i, f in enumerate(files)]
        if shot.get("kind") == "movie":
            movie = got[0]
        else:
            fps = float(shot.get("fps") or source.get("fps") or 24)
            sub = folder / "frames"
            sub.mkdir()
            movie = _join([p.rename(sub / p.name) for p in got], fps, folder / "result.mp4")
        name = f"{Path(str(source.get('name') or 'picture')).stem} ({workflow}){movie.suffix}"
        out["picture"] = picture.import_picture(name, movie.read_bytes())
    if not caption and not shot:
        raise BridgeError("the workflow gave back nothing formwav can use", 500)
    return out


def _set(run_id: str, **fields) -> None:
    with _lock:
        if run_id in _runs:
            _runs[run_id].update(fields)


def _work(run_id: str, root: str, workflow: str, types: dict[str, str], source: dict, at: float, slots: dict, reuse: bool, stop: threading.Event) -> None:
    folder = Path(tempfile.mkdtemp(prefix="formbridge-", dir=str(data_dir())))
    sent: list[str] = []
    try:
        movie = picture.folder() / f"{source['id']}{source['suffix']}"
        filled = dict(slots)
        for slot, kind in types.items():
            if kind in STILL_SLOTS:
                input_id = _upload(root, "still", _frame(movie, at, folder / f"{slot}.png"))
            else:
                input_id = _upload(root, "movie", movie)
            sent.append(input_id)
            filled[slot] = input_id
        _set(run_id, state="queued", progress=0.1)
        asked = {"workflow": workflow, "slots": filled, "client_id": CLIENT_ID, "reuse": reuse}
        job = call("POST", "/jobs", root, asked, 30).get("job") or {}
        while job.get("state") in ("queued", "running"):
            if stop.is_set():
                call("POST", f"/jobs/{job['id']}/cancel", root, {}, 10)
                _set(run_id, state="cancelled")
                return
            time.sleep(POLL_SECONDS)
            job = call("GET", f"/jobs/{job['id']}", root).get("job") or {}
            step = job.get("progress") or {}
            progress = 0.1 + 0.75 * min(1.0, float(step.get("value") or 0) / float(step["max"])) if step.get("max") else None
            _set(run_id, state=job.get("state") or "running", **({"progress": progress} if progress is not None else {}))
        if job.get("state") != "done":
            err = job.get("error") or {}
            _set(run_id, state="failed", error=err.get("message") or f"The ComfyUI job ended {job.get('state')}.")
            return
        _set(run_id, state="landing", progress=0.85)
        _set(run_id, state="done", progress=1.0, result=_land(root, job, source, folder, workflow))
    except (BridgeError, media.MediaError, OSError, ValueError, KeyError) as err:
        _set(run_id, state="failed", error=str(err))
    finally:
        for input_id in sent:
            try:
                call("DELETE", f"/inputs/{urllib.parse.quote(input_id)}", root)
            except BridgeError:
                pass
        shutil.rmtree(folder, ignore_errors=True)


def start(workflow: str, picture_id: str, at: float, slots: dict, reuse: bool) -> dict:
    root = normalize_base(settings()["base"])
    try:
        source = picture.record(picture_id)
    except KeyError as err:
        raise BridgeError("the session's picture is not in the media store", 404) from err
    entry = call("GET", f"/workflows/{_quoted(workflow)}", root)
    fits, needs = _fits(entry)
    if not fits:
        raise BridgeError(f"formwav cannot fill this workflow from the picture alone; it also needs: {', '.join(needs) or 'a picture slot'}", 400)
    types = {str(s["name"]): str(s["type"]) for s in entry.get("slots") or [] if s.get("type") in STILL_SLOTS | MOVIE_SLOTS and s.get("required")}
    if not types:
        first = next(s for s in entry.get("slots") or [] if s.get("type") in STILL_SLOTS | MOVIE_SLOTS)
        types = {str(first["name"]): str(first["type"])}
    run_id = uuid.uuid4().hex
    stop = threading.Event()
    with _lock:
        for old in [k for k, v in _runs.items() if v["state"] in ("done", "failed", "cancelled")][: max(0, len(_runs) - KEPT_RUNS)]:
            del _runs[old]
        _runs[run_id] = {"id": run_id, "workflow": workflow, "state": "sending", "progress": 0.0, "stop": stop}
    args = (run_id, root, workflow, types, source, at, slots, reuse, stop)
    threading.Thread(target=_work, args=args, daemon=True, name="formbridge-run").start()
    return status(run_id)


def status(run_id: str) -> dict:
    with _lock:
        run = _runs.get(run_id)
        if run is None:
            raise BridgeError("no such ComfyUI run in this engine", 404)
        return {k: v for k, v in run.items() if k != "stop"}


def cancel(run_id: str) -> dict:
    with _lock:
        run = _runs.get(run_id)
        if run is None:
            raise BridgeError("no such ComfyUI run in this engine", 404)
        run["stop"].set()
    return status(run_id)
