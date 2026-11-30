"""The Rust crates formwav ships, for scripts/notices.py: every crate reachable from the shipped roots in their Cargo.lock
files (the desktop shell, the audio core built as the engine's module and the window's WebAssembly, and the plug-in host
helper), with each crate's licence files from the local cargo registry. A lock file lists the dependencies of every
feature and of build scripts too, so the list may hold a few crates that only build the app; their texts are kept."""

from __future__ import annotations

import glob
import json
import os
import subprocess
import tomllib
from typing import Dict, List, Optional, Tuple

# (folder of the Cargo.lock, the shipped crate the walk starts from), from the repository root
ROOTS = (
    ("src-tauri", "formwav-desktop"),
    ("native/formwav-dsp", "formwav-dsp"),
    ("native/formwav-host", "fwhost"),
)
LICENCE_PREFIXES = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "COPYRIGHT", "UNLICENSE", "AUTHORS")
Crate = Tuple[str, str]


def locked_crates(repo: str) -> List[Crate]:
    """Every registry crate the shipped roots reach, over all their lock files, sorted by name and version."""
    found = set()
    for folder, root in ROOTS:
        found |= _reachable(os.path.join(repo, folder, "Cargo.lock"), root)
    return sorted(found)


def _reachable(lock: str, root_name: str) -> set:
    with open(lock, "rb") as handle:
        packages = tomllib.load(handle)["package"]
    versions: Dict[str, List[str]] = {}
    for package in packages:
        versions.setdefault(package["name"], []).append(package["version"])
    by_key = {(p["name"], p["version"]): p for p in packages}
    root = next(p for p in packages if p["name"] == root_name)
    seen, queue = set(), [(root["name"], root["version"])]
    while queue:
        key = queue.pop()
        for spec in by_key[key].get("dependencies", []):
            dep = _dependency(spec, versions)
            if dep not in seen:
                seen.add(dep)
                queue.append(dep)
    return {crate for crate in seen if "source" in by_key[crate]}


def _dependency(spec: str, versions: Dict[str, List[str]]) -> Crate:
    parts = spec.split(" ")
    if len(parts) >= 2:
        return parts[0], parts[1]
    return parts[0], versions[parts[0]][0]


def cargo_metadata(repo: str, offline: bool) -> Dict[Crate, dict]:
    """cargo metadata for each root's workspace, merged; empty for a workspace cargo cannot read here."""
    cargo = os.environ.get("CARGO", "cargo")
    command = [cargo, "metadata", "--format-version", "1", "--locked"] + (["--offline"] if offline else [])
    merged: Dict[Crate, dict] = {}
    for folder, _root in ROOTS:
        try:
            done = subprocess.run(command, cwd=os.path.join(repo, folder), capture_output=True, text=True, check=True, timeout=900)
        except (OSError, subprocess.SubprocessError):
            continue
        merged.update({(p["name"], p["version"]): p for p in json.loads(done.stdout)["packages"]})
    return merged


def _registry_manifest(crate: Crate) -> Optional[str]:
    home = os.environ.get("CARGO_HOME", os.path.join(os.path.expanduser("~"), ".cargo"))
    found = glob.glob(os.path.join(home, "registry", "src", "*", f"{crate[0]}-{crate[1]}", "Cargo.toml"))
    return found[0] if found else None


def _from_manifest(path: str) -> dict:
    with open(path, "rb") as handle:
        package = tomllib.load(handle).get("package", {})
    return {"license": package.get("license"), "license_file": package.get("license-file"),
            "repository": package.get("repository"), "manifest_path": path}


def describe(crate: Crate, metadata: Dict[Crate, dict]) -> dict:
    """The crate's licence, source and licence files; state is files, no-files (the crate ships none) or missing."""
    meta = metadata.get(crate)
    if meta is None:
        manifest = _registry_manifest(crate)
        meta = _from_manifest(manifest) if manifest else {}
    folder = os.path.dirname(meta["manifest_path"]) if meta.get("manifest_path") else None
    files = _licence_files(folder, meta.get("license_file")) if folder and os.path.isdir(folder) else []
    return {
        "licence": meta.get("license") or ("see licence file" if meta.get("license_file") else "unknown here"),
        "source": meta.get("repository") or f"https://crates.io/crates/{crate[0]}/{crate[1]}",
        "files": files,
        "state": "files" if files else ("no-files" if folder and os.path.isdir(folder) else "missing"),
    }


def _licence_files(folder: str, named: Optional[str]) -> List[Tuple[str, str]]:
    names = sorted(name for name in os.listdir(folder) if name.upper().startswith(LICENCE_PREFIXES)
                   and os.path.isfile(os.path.join(folder, name)))
    if named and named not in names and os.path.isfile(os.path.join(folder, named)):
        names.append(named)
    files = []
    for name in names:
        with open(os.path.join(folder, name), "r", encoding="utf-8", errors="replace") as handle:
            files.append((name, handle.read()))
    return files
