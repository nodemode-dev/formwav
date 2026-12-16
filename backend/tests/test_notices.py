"""THIRD-PARTY-NOTICES.txt: the engine serves it for Preferences > About, and scripts/notices.py --check holds it to
what ships (the Python packages, npm production packages, Rust crates, vendored code, the helpers' shared libraries,
the PyInstaller bootloader, the Python runtime and the FFmpeg build)."""

import importlib
import json
import sys

import pytest
from conftest import ROOT

sys.path.insert(0, str(ROOT / "scripts"))
notices = importlib.import_module("notices")


def test_the_engine_serves_the_third_party_notices(client):
    res = client.get("/api/notices")
    assert res.status_code == 200 and res.headers["content-type"].startswith("text/plain")
    for line in ("python: fastapi 0.115.14", "python: pyinstaller ", "npm: @xterm/xterm ", "crate: tauri ",
                 "vendored: libnyquist ", "library: libsndfile ", "binary: ffmpeg ", "runtime: python "):
        assert line in res.text


def test_missing_notices_are_reported_not_invented(client, tmp_path, monkeypatch):
    from app.routers import health

    monkeypatch.setattr(health, "notices_path", lambda: tmp_path / "none.txt")
    assert client.get("/api/notices").status_code == 404


def test_the_committed_notices_cover_everything_that_ships():
    assert notices.check() == []


def test_the_check_names_a_component_whose_notice_is_gone(tmp_path):
    sections = [s for s in notices.previous() if not (s.kind == "crate" and s.name == "tauri") and s.name != "fastapi"]
    trimmed = tmp_path / "notices.txt"
    trimmed.write_text(notices.render(sections), encoding="utf-8")
    problems = notices.check(str(trimmed))
    assert any(p.startswith("crate tauri ") and p.endswith("ships but has no notice") for p in problems)
    assert "python fastapi 0.115.14 is pinned but the notices list None" in problems


def test_the_check_names_a_component_that_no_longer_ships(tmp_path):
    extra = notices.Section("npm", "left-behind", "1.0.0", "MIT", "https://example.invalid/", [("LICENSE", "MIT text\n")])
    grown = tmp_path / "notices.txt"
    grown.write_text(notices.render([*notices.previous(), extra]), encoding="utf-8")
    assert notices.check(str(grown)) == ["npm left-behind 1.0.0 has a notice but no longer ships"]


def test_render_and_parse_round_trip_with_shared_texts():
    body = "Permission is hereby granted\n"
    sections = [notices.Section("crate", "a", "1.0.0", "MIT", "https://a.invalid", [("LICENSE", body)], "a note"),
                notices.Section("crate", "b", "2.0.0", "MIT", "https://b.invalid", [("LICENSE-MIT", body)])]
    text = notices.render(sections)
    assert text.count(body) == 1 and "shared text T1" in text
    back = notices.parse(text)
    assert [(s.kind, s.name, s.version, s.note, s.files) for s in back] == [
        ("crate", "a", "1.0.0", "a note", [("LICENSE", body)]), ("crate", "b", "2.0.0", "", [("LICENSE-MIT", body)])]


def test_requested_extras_and_every_system_s_markers_are_followed():
    assert notices._wanted('httptools>=0.6.3; extra == "standard"', frozenset({"standard"})) == ("httptools", frozenset())
    assert notices._wanted('httptools>=0.6.3; extra == "standard"', frozenset()) is None
    assert notices._wanted('pywin32-ctypes>=0.2.0; sys_platform == "win32"', frozenset()) == ("pywin32-ctypes", frozenset())
    assert notices._wanted('SecretStorage>=3.2; sys_platform == "linux"', frozenset()) == ("secretstorage", frozenset())
    assert notices._wanted('pytest; extra == "test"', frozenset()) is None


def test_build_tools_are_not_shipped_but_the_bootloader_is():
    roots = notices.requirement_roots()
    assert "maturin" not in roots and "pyinstaller" not in roots and roots["uvicorn"] == ("0.39.0", frozenset({"standard"}))
    listed = {(s.kind, s.name) for s in notices.previous()}
    assert ("python", "pyinstaller") in listed and ("python", "maturin") not in listed


def test_only_production_npm_packages_ship():
    lock = json.loads((ROOT / "frontend" / "package-lock.json").read_text())
    shipped = {name for name, _meta in notices.npm_production(str(ROOT / "frontend" / "package-lock.json"))}
    dev = {path.split("node_modules/")[-1] for path, meta in lock["packages"].items() if meta.get("dev")}
    assert shipped and not (shipped & dev) and "vite" not in shipped and "typescript" not in shipped


@pytest.mark.parametrize("path", ["src-tauri/tauri.conf.json"])
def test_the_installers_carry_the_notices(path):
    resources = json.loads((ROOT / path).read_text())["bundle"]["resources"]
    assert resources.get("../THIRD-PARTY-NOTICES.txt") == "THIRD-PARTY-NOTICES.txt"


@pytest.mark.parametrize(("script", "line"), [("build_macos_app", '--add-data "../THIRD-PARTY-NOTICES.txt:."'),
                                              ("backend/formwav-engine-linux.spec", '("../THIRD-PARTY-NOTICES.txt", ".")'),
                                              ("build_windows_app.ps1", '"--add-data", "..\\THIRD-PARTY-NOTICES.txt;."')])
def test_the_frozen_engine_carries_the_notices(script, line):
    assert line in (ROOT / script).read_text()


def test_packages_that_publish_no_licence_file_carry_the_vendored_texts():
    bare = [s for s in notices.previous() if not s.files and s.kind in ("python", "crate", "npm")]
    assert all(notices.notices_texts.folder(str(ROOT), s.kind, s.name, s.version) is None for s in bare)
    filled = [s for s in notices.previous() if "vendored in scripts/licence_texts/" in s.note]
    assert ("crate", "objc2", "0.6.4") in {(s.kind, s.name, s.version) for s in filled}
    for section in filled:
        names = [name for name, _body in section.files]
        assert names[-1] == "SOURCE.txt" and len(names) >= 2
        assert "upstream files from https://" in section.note or "reconstructed from SPDX" in section.note


def test_the_vendored_texts_name_their_origin(tmp_path):
    folder = tmp_path / "scripts" / "licence_texts" / "crate" / "demo-1.0.0"
    folder.mkdir(parents=True)
    (folder / "LICENSE").write_text("MIT text\n", encoding="utf-8")
    (folder / "SOURCE.txt").write_text("Upstream licence files.\nRepository: https://example.invalid/demo\nRef: abc123\n"
                                       "Files:\n  LICENSE: https://example.invalid/demo/blob/abc123/LICENSE\n", encoding="utf-8")
    files, note = notices.notices_texts.fill(str(tmp_path), "crate", "demo", "1.0.0")
    assert [name for name, _body in files] == ["LICENSE", "SOURCE.txt"]
    assert "upstream files from https://example.invalid/demo at abc123" in note
    assert notices.notices_texts.fill(str(tmp_path), "crate", "demo", "2.0.0") is None
