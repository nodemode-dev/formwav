"""v2.42.0: saved device groups: a named set of a track's audio effects (racks among them), kept in one JSON file in
the data folder so a group saved on one track can be dropped onto any track of any session, as one step. The app reads
the whole list and writes it back whole; each group's effects are checked for shape here and cleaned by the session
when they are dropped in, and the file is replaced atomically."""

from __future__ import annotations

import json
import os
import tempfile

from fastapi import APIRouter, Body, HTTPException

from ..core.paths import data_dir

router = APIRouter()

MAX_GROUPS = 200
MAX_DEVICES = 32
MAX_BYTES = 512 * 1024


def _path():
    return data_dir() / "device-groups.json"


def _clean(items: object) -> list[dict]:
    if not isinstance(items, list) or len(items) > MAX_GROUPS:
        raise HTTPException(422, f"device groups must be a list of at most {MAX_GROUPS}")
    out: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            raise HTTPException(422, "each device group is an object")
        name, fx = item.get("name"), item.get("fx")
        if not isinstance(name, str) or not name.strip() or len(name) > 60:
            raise HTTPException(422, "a device group's name is 1 to 60 characters")
        if not isinstance(fx, list) or not fx or len(fx) > MAX_DEVICES:
            raise HTTPException(422, f"a device group holds 1 to {MAX_DEVICES} devices")
        if not all(isinstance(f, dict) and isinstance(f.get("kind"), str) for f in fx):
            raise HTTPException(422, "each device names its kind")
        out.append({"name": name.strip(), "fx": fx})
    if len(json.dumps(out)) > MAX_BYTES:
        raise HTTPException(422, "the device groups are too large to keep")
    return out


@router.get("/device-groups")
def list_groups() -> list[dict]:
    try:
        return _clean(json.loads(_path().read_text()))
    except FileNotFoundError:
        return []
    except (ValueError, HTTPException):
        return []


@router.put("/device-groups")
def save_groups(items: list = Body(...)) -> list[dict]:
    groups = _clean(items)
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".device-groups-", suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(groups, f, indent=1)
    os.replace(tmp, path)
    return groups
