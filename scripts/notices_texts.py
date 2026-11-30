"""Vendored licence texts for scripts/notices.py: packages whose published files carry no licence text get it from
scripts/licence_texts/<kind>/<name>-<version>/, which holds the upstream licence files (or the standard SPDX text where
upstream has none) and a SOURCE.txt naming where each file came from. The section keeps its own licence and source and
gains those files, SOURCE.txt included, and a note naming the origin."""

from __future__ import annotations

import os
from typing import List, Optional, Tuple

FOLDER = "scripts/licence_texts"
SOURCE = "SOURCE.txt"
KIND_WORDS = {"crate": "published crate", "python": "distribution", "npm": "package"}


def folder(repo: str, kind: str, name: str, version: str) -> Optional[str]:
    path = os.path.join(repo, FOLDER, kind, f"{name}-{version}")
    return path if os.path.isfile(os.path.join(path, SOURCE)) else None


def files(path: str) -> List[Tuple[str, str]]:
    """The licence files, then SOURCE.txt."""
    names = sorted(n for n in os.listdir(path) if n != SOURCE and os.path.isfile(os.path.join(path, n)))
    picked = []
    for name in [*names, SOURCE]:
        with open(os.path.join(path, name), "r", encoding="utf-8", errors="replace") as handle:
            picked.append((name, handle.read()))
    return picked


def origin(source_text: str) -> str:
    """One line naming where the texts came from, read from SOURCE.txt."""
    lines = [line.strip() for line in source_text.splitlines() if line.strip()]
    if lines and lines[0].startswith("reconstructed"):
        return lines[0]
    fields: dict = {}
    for line in lines:
        if ": " in line and not line.startswith("http"):
            key, value = line.split(": ", 1)
            fields.setdefault(key, value)
    repo, ref = fields.get("Repository"), fields.get("Ref")
    if not (repo and ref):
        return "see SOURCE.txt"
    later = (" (the published commit carries no licence text; SOURCE.txt names the later commit each file comes from)"
             if "later" in source_text else "")
    return f"upstream files from {repo} at {ref}{later}"


def fill(repo: str, kind: str, name: str, version: str) -> Optional[Tuple[List[Tuple[str, str]], str]]:
    """(files, note) from the vendored texts for a package that ships none, or None when none are vendored."""
    path = folder(repo, kind, name, version)
    if path is None:
        return None
    picked = files(path)
    rel = os.path.relpath(path, repo).replace(os.sep, "/")
    note = (f"The {KIND_WORDS.get(kind, 'package')} carries no licence file; the texts below are vendored in {rel}/: "
            f"{origin(picked[-1][1])}. Its SOURCE.txt gives the URL of each file.")
    return picked, note
