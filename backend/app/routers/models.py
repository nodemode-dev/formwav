"""Routes for what Preferences keeps in the engine (2.25.0): the models on this computer (remove one, open their folder,
what they take on disk) and the cloud providers' keys and the agent's model (services/secrets.py). A key goes in and
never comes out: the status answers whether it is kept, from where, and its last four characters."""

from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException

from ..services import models_disk, secrets
from ..services.providers import ProviderError

router = APIRouter()


def _run(fn, *args):
    try:
        return fn(*args)
    except ProviderError as err:
        raise HTTPException(err.status, str(err)) from err


@router.get("/models/disk")
def models_disk_usage() -> dict:
    return models_disk.disk()


@router.post("/models/open-folder")
def models_open_folder() -> dict:
    return _run(models_disk.open_folder)


@router.delete("/providers/local-speech/{engine}")
def local_speech_remove(engine: str) -> dict:
    return _run(models_disk.remove_engine, engine)


@router.delete("/providers/local-dub/{lang}")
def local_dub_remove(lang: str) -> dict:
    return _run(models_disk.remove_dub, lang)


@router.get("/keys")
def keys_status() -> dict:
    return {**secrets.where(), "keys": [{"name": name, "label": label, "link": secrets.LINKS.get(name, ""), **secrets.summary(name)} for name, label in secrets.KEYS.items()], "agentModel": secrets.agent_model(), "defaultAgentModel": secrets.DEFAULT_AGENT_MODEL}


@router.put("/keys/{name}")
def keys_save(name: str, body: dict = Body(...)) -> dict:
    if name not in secrets.KEYS:
        raise HTTPException(404, f"no key named {name}")
    value = body.get("value")
    if not isinstance(value, str) or not value.strip():
        raise HTTPException(422, "send the key as value")
    try:
        kept = secrets.put(name, value)
    except ValueError as err:
        raise HTTPException(422, str(err)) from err
    except OSError as err:
        raise HTTPException(500, f"the key could not be kept: {err}") from err
    return {"kept": kept, **secrets.summary(name)}


@router.delete("/keys/{name}")
def keys_forget(name: str) -> dict:
    if name not in secrets.KEYS:
        raise HTTPException(404, f"no key named {name}")
    secrets.delete(name)
    return secrets.summary(name)


@router.put("/settings/agent-model")
def agent_model_save(body: dict = Body(...)) -> dict:
    try:
        return {"agentModel": secrets.set_agent_model(str(body.get("model", "")))}
    except ValueError as err:
        raise HTTPException(422, str(err)) from err


@router.get("/settings/dock-tour")
def dock_tour() -> dict:
    return {"seen": secrets._settings().get("dockTourSeen") is True}


@router.put("/settings/dock-tour")
def dock_tour_save(body: dict = Body(...)) -> dict:
    if not isinstance(body.get("seen"), bool):
        raise HTTPException(422, "seen is true or false")
    with secrets._lock:
        found = {**secrets._settings(), "dockTourSeen": body["seen"]}
        secrets.data_dir().mkdir(parents=True, exist_ok=True)
        secrets._write(secrets.data_dir() / "settings.json", found)
    return {"seen": body["seen"]}


@router.get("/settings/titlebar")
def titlebar() -> dict:
    """Linux: whether the window uses the desktop's own titlebar (the shell reads desktopTitlebar when it opens the window)."""
    return {"desktop": secrets._settings().get("desktopTitlebar") is True}


@router.put("/settings/titlebar")
def titlebar_save(body: dict = Body(...)) -> dict:
    if not isinstance(body.get("desktop"), bool):
        raise HTTPException(422, "desktop is true or false")
    found = secrets._settings()
    if body["desktop"]:
        found["desktopTitlebar"] = True
    else:
        found.pop("desktopTitlebar", None)
    with secrets._lock:
        secrets.data_dir().mkdir(parents=True, exist_ok=True)
        secrets._write(secrets.data_dir() / "settings.json", found)
    return {"desktop": body["desktop"]}
