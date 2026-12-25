"""Third-party plugins (CLAP, VST3 and LADSPA) as effects, through formwav-host (native/formwav-host, `fwhost`).

The host runs as its own process for every job, so a plugin that crashes ends that job and never the engine. A scan
of the system's plugin folders (and FORMWAV_PLUGIN_PATH, and the folders added in Settings) lists what is installed; each plugin then appears in the
effect catalogue's "Plugins" group as `plugin:<format>:<path>`, so the Inspector, ranges in the repair area, the in-app
agent and the MCP server all reach plugins the way they reach any effect. Only a plugin the scan found can be loaded:
loading a library runs its code, so a path is never taken from a request. Applying one renders the media through it
offline (with an optional tail of silence to let reverbs and delays ring out) into new media; the source is kept.
FORMWAV_HOST_BIN names the host binary; otherwise the repository's build is used.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import queue
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from . import media
from ..core.paths import data_dir
from ..core.version import VERSION

REPO_HOST = Path(__file__).resolve().parents[3] / "native" / "formwav-host" / "target"
_scanned: list[dict] | None = None
_scan_lock = threading.Lock()


def host_binary() -> str:
    named = os.environ.get("FORMWAV_HOST_BIN", "")
    if named and Path(named).is_file():
        return named
    for build in ("release", "debug"):
        candidate = REPO_HOST / build / ("fwhost.exe" if os.name == "nt" else "fwhost")
        if candidate.is_file():
            return str(candidate)
    found = shutil.which("fwhost")
    if found:
        return found
    raise media.MediaError("formwav's plugin host is not built: run `cargo build --release` in native/formwav-host (or set FORMWAV_HOST_BIN)")


def scan(refresh: bool = False) -> list[dict]:
    """The plugins installed here, cached until a refresh; a plugin that could not be read is listed with its reason."""
    global _scanned
    if sys.platform == "android":
        _scanned = []
        return _scanned
    if _scanned is not None and not refresh:
        return _scanned
    before = _scanned
    with _scan_lock:
        if _scanned is not None and (not refresh or _scanned is not before):
            return _scanned
        if _scanned is None:
            apply_folders()
        # built whole, then kept: a request answered while the LV2 scan still ran saw the CLAP and VST3 plugins alone
        try:
            found = _host_scan(refresh)
        except (media.MediaError, OSError):
            found = []
        _scanned = found + _lv2_scan()
        return _scanned


#: How long fwhost may say nothing while it scans (it gives one file 30 seconds), and how it words a file that took longer
SCAN_SILENCE = 45
SCAN_HUNG = "did not answer within 30 seconds"


def _kept_scan() -> dict[str, list[dict]]:
    """What earlier scans read of each plug-in file, by its stamp (format, size, date and path), from this version."""
    try:
        kept = json.loads((data_dir() / "plugin-scan.json").read_text(encoding="utf-8"))
        return kept["files"] if kept["version"] == VERSION else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _worth_keeping(entries: list[dict], refresh: bool) -> bool:
    """Whether a file read before is not read again: one that was read, or one that hung, until a scan is asked for."""
    if refresh:
        return not any("error" in e or e.get("execstack") for e in entries)
    return all("error" not in e or SCAN_HUNG in str(e["error"]) for e in entries)


def _host_scan(refresh: bool) -> list[dict]:
    """fwhost's scan read line by line as each file is done: files unchanged since an earlier scan are taken from it,
    and a scan that stops keeps what it found and says where it stopped."""
    kept = {stamp: entries for stamp, entries in _kept_scan().items() if _worth_keeping(entries, refresh)}
    found: list[dict] = []
    files: dict[str, list[dict]] = {}
    stamp, cut = "", ""
    with tempfile.TemporaryDirectory(prefix="formwav-scan-") as tmp:
        known = Path(tmp) / "known.txt"
        known.write_text("\n".join(kept), encoding="utf-8")
        env = {**os.environ, "FORMWAV_EXECSTACK_HELPER": "1" if execstack_helper() else "0", "FWHOST_SCAN_KNOWN": str(known)}
        proc = subprocess.Popen([host_binary(), "scan"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        lines: queue.SimpleQueue = queue.SimpleQueue()

        def read() -> None:
            for line in proc.stdout or ():
                lines.put(line)
            lines.put(None)

        threading.Thread(target=read, daemon=True).start()
        while True:
            try:
                line = lines.get(timeout=SCAN_SILENCE)
            except queue.Empty:
                cut = f"the scan gave no answer for {SCAN_SILENCE} seconds"
                proc.kill()
                break
            if line is None:
                break
            text = line.decode(errors="replace").strip("[], \t\r\n")
            try:
                entry = json.loads(text) if text else None
            except ValueError:
                entry = None
            if not isinstance(entry, dict):
                continue
            if "file" in entry:
                stamp = str(entry["file"])
                files[stamp] = list(kept.get(stamp, [])) if entry.get("known") else []
                found += [{**e, "error": f"{e['error']}; Scan again reads it once more"} if "error" in e else e for e in files[stamp]]
                continue
            found.append(entry)
            if stamp and entry.get("format") != "au":
                files[stamp].append(entry)
        code = proc.wait()
    if not cut and code != 0:
        cut = f"the scan ended early (exit status {code})"
    if cut:
        files.pop(stamp, None)
        files = {**kept, **files}
        path = stamp.split(" ", 3)[-1]
        found.append({"format": "scan", "path": path, "name": "Plug-in scan", "error": f"{cut}{f' at {path}' if path else ''}; plug-ins after it are not listed, and Scan again tries once more"})
    if files:
        try:
            data_dir().mkdir(parents=True, exist_ok=True)
            media._write_atomic(data_dir() / "plugin-scan.json", json.dumps({"version": VERSION, "files": files}).encode())
        except OSError as err:
            print(f"formwav: the plug-in scan could not be kept, so the next start reads every file again: {err}", file=sys.stderr)
    return found


EXECSTACK_KEY = "pluginExecStackHelper"
EXECSTACK_TUNABLE = "glibc.rtld.execstack=2"


def execstack_helper() -> bool:
    """Q34: on Linux, a plug-in that needs an executable stack (which glibc 2.41 and later refuse once a program runs)
    is loaded only in a helper process started with GLIBC_TUNABLES=glibc.rtld.execstack=2; formwav's own processes keep
    the protection. On by default; Preferences turns it off, and such a plug-in is then listed with the reason."""
    from . import secrets

    return secrets._settings().get(EXECSTACK_KEY) is not False


def set_execstack_helper(on: bool) -> bool:
    from . import secrets

    found = secrets._settings()
    if on:
        found.pop(EXECSTACK_KEY, None)
    else:
        found[EXECSTACK_KEY] = False
    with secrets._lock:
        secrets.data_dir().mkdir(parents=True, exist_ok=True)
        secrets._write(secrets.data_dir() / "settings.json", found)
    scan(refresh=True)
    return execstack_helper()


def _execstack(path: str) -> bool:
    """Whether the plug-in at `path` loads only in the executable-stack helper (the scan marked it, fwhost's
    execstack_retry, and the helper is on)."""
    marked = any(p.get("path") == path and p.get("execstack") and "error" not in p for p in _scanned or [])
    return marked and execstack_helper() and sys.platform.startswith("linux")


def _host(path: str) -> list[str]:
    """The plug-in host's command for the plug-in at `path`: fwhost itself, or fwhost started with an executable stack
    allowed for one that needs it."""
    if _execstack(path):
        own = os.environ.get("GLIBC_TUNABLES", "")
        return ["env", f"GLIBC_TUNABLES={own + ':' if own else ''}{EXECSTACK_TUNABLE}", host_binary()]
    return [host_binary()]


FOLDERS_KEY = "pluginFolders"
MAX_FOLDERS = 32
_ENV_NAMES = ("FORMWAV_PLUGIN_PATH", "LV2_PATH")
# the environment's own value of each name (what was there before the added folders were joined), and what was set
_env_base: dict[str, str | None] = {name: os.environ.get(name) for name in _ENV_NAMES}
_env_set: dict[str, str | None] = {}


def _lv2_defaults() -> list[str]:
    """Where lilv looks when LV2_PATH is not set, so naming a folder of one's own keeps the usual places."""
    home = Path.home()
    if os.name == "nt":
        return [str(Path(os.environ.get("APPDATA", home)) / "LV2"), str(Path(os.environ.get("COMMONPROGRAMFILES", "C:/Program Files/Common Files")) / "LV2")]
    if os.uname().sysname == "Darwin":
        return [str(home / "Library/Audio/Plug-Ins/LV2"), "/Library/Audio/Plug-Ins/LV2", "/usr/local/lib/lv2", "/usr/lib/lv2"]
    return [str(home / ".lv2"), "/usr/local/lib/lv2", "/usr/lib/lv2"]


def folders() -> list[str]:
    """The plug-in folders added in Settings, kept in the engine's settings.json."""
    from . import secrets

    kept = secrets._settings().get(FOLDERS_KEY)
    return [f for f in kept if isinstance(f, str) and f] if isinstance(kept, list) else []


def _refresh_base() -> None:
    """A value someone else set since the folders were last joined (a launcher, a test) becomes the new base."""
    for name in _ENV_NAMES:
        now = os.environ.get(name)
        if name not in _env_set or now != _env_set[name]:
            _env_base[name] = now


def environment_folders() -> list[str]:
    """The folders FORMWAV_PLUGIN_PATH names in the environment, apart from the ones added in Settings."""
    _refresh_base()
    return [f for f in (_env_base["FORMWAV_PLUGIN_PATH"] or "").split(os.pathsep) if f]


def apply_folders() -> None:
    """The added folders joined to the environment every helper inherits: the scan (fwhost reads FORMWAV_PLUGIN_PATH)
    and LV2 hosting, which finds a bundle by its URI through LV2_PATH when it is loaded, not only when scanned."""
    _refresh_base()
    extra = folders()
    want: dict[str, str | None] = dict(_env_base)
    if extra:
        own = [p for p in (_env_base["FORMWAV_PLUGIN_PATH"] or "").split(os.pathsep) if p]
        want["FORMWAV_PLUGIN_PATH"] = os.pathsep.join([*own, *extra])
        lv2 = [p for p in (_env_base["LV2_PATH"] or "").split(os.pathsep) if p] or _lv2_defaults()
        want["LV2_PATH"] = os.pathsep.join([*lv2, *extra])
    for name, value in want.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value
        _env_set[name] = value


def set_folders(paths: object) -> list[str]:
    """Keep these folders (each a full path to a folder that exists here), drop the rest, and scan again."""
    from . import secrets

    if not isinstance(paths, list) or len(paths) > MAX_FOLDERS:
        raise ValueError(f"folders is a list of at most {MAX_FOLDERS} paths")
    kept: list[str] = []
    for raw in paths:
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError("each folder is a path")
        path = Path(raw.strip()).expanduser()
        if not path.is_absolute():
            raise ValueError(f"{raw} is not a full path")
        if not path.is_dir():
            raise ValueError(f"{raw} is not a folder on this computer")
        if str(path) not in kept:
            kept.append(str(path))
    found = secrets._settings()
    if kept:
        found[FOLDERS_KEY] = kept
    else:
        found.pop(FOLDERS_KEY, None)
    with secrets._lock:
        secrets.data_dir().mkdir(parents=True, exist_ok=True)
        secrets._write(secrets.data_dir() / "settings.json", found)
    apply_folders()
    scan(refresh=True)
    return kept


def lv2_binary() -> str:
    """AU-27: fwlv2 (native/formwav-lv2), the LV2 host; FORMWAV_FWLV2 names it in the desktop app."""
    return os.environ.get("FORMWAV_FWLV2") or str(Path(__file__).resolve().parents[3] / "native" / "formwav-lv2" / ("fwlv2.exe" if os.name == "nt" else "fwlv2"))


_lv2_listing: dict[str, dict] = {}


def _lv2_scan() -> list[dict]:
    """AU-27: the LV2 plugins lilv finds (LV2_PATH, else its default places), as scan entries (format lv2, path the
    plugin's URI); one fwlv2 cannot host is listed with the reason, as an unreadable CLAP or VST3 plugin is."""
    if not Path(lv2_binary()).is_file():
        return []
    try:
        done = subprocess.run([lv2_binary(), "list"], capture_output=True, timeout=120)
        rows = json.loads(done.stdout or b"[]") if done.returncode == 0 else []
    except (subprocess.TimeoutExpired, ValueError, OSError):
        return []
    entries = []
    for r in rows:
        _lv2_listing[r["uri"]] = r
        # an instrument: no audio input, or classed as one (some synths keep an audio input they ignore)
        entry = {"format": "lv2", "path": r["uri"], "name": r["name"] or r["uri"].rsplit("/", 1)[-1], "vendor": r.get("vendor") or "", "instrument": r["audio_in"] == 0 or r.get("class") == "Instrument Plugin", "editor": bool(r.get("editor"))}
        if not r.get("supported"):
            entry["error"] = r.get("reason", "not hostable")
        entries.append(entry)
    return entries


def catalogue_group() -> list[dict]:
    """The "Plugins" group of the effect catalogue, empty when nothing is installed or the host is not built."""
    effects = [
        {
            "id": f"plugin:{p['format']}:{p['path']}",
            "label": f"{p['name']} ({p['format'].upper()})",
            "params": [{"id": "tail", "label": "Tail", "min": 0, "max": 10, "default": 0, "unit": "s"}],
            "retimes": False,
            "learnsNoise": False,
        }
        for p in scan()
        if "error" not in p and not p.get("instrument")
    ]
    return [{"group": "Plugins", "effects": effects}] if effects else []


def instruments() -> list[dict]:
    """PT-15, S17: the CLAP, VST3 and LV2 instruments installed here (a VST3 class whose subcategories hold Instrument,
    an LV2 plugin with no audio input or classed as an instrument), as note tracks offer them (plugin:<format>:<path>,
    a name, the format, and whether its own editor opens here)."""
    return [{"id": f"plugin:{p['format']}:{p['path']}", "name": p["name"], "format": p["format"], "editor": p["format"] in ("clap", "vst3") or bool(p.get("editor"))} for p in scan() if "error" not in p and p.get("instrument")]


class _Tail:
    """What a helper writes to a pipe nobody waits on, read as it comes so the helper never stops at a full one; the
    last 64 KB are kept."""

    KEPT = 1 << 16

    def __init__(self, pipe):
        self.data = b""
        self.thread = threading.Thread(target=self._read, args=(pipe,), daemon=True)
        self.thread.start()

    def _read(self, pipe) -> None:
        try:
            while part := pipe.read1(self.KEPT):
                self.data = (self.data + part)[-self.KEPT :]
        except (OSError, ValueError):
            pass

    def lines(self) -> list[str]:
        self.thread.join(2)
        return self.data.decode(errors="replace").strip().splitlines()


#: How long an instrument's helper may take to start, or to play one block, before it is given up
HELPER_SILENCE = 120


def _play_live(command: list[str],notes: list[tuple[int, int, int, int]], rate: int, label: str, expression: dict, plugin_name: str) -> dict:
    """v2.39.0: a performance with bend or the mod wheel played through the instrument's live helper (the same one a
    keyboard plays), block by block from its start, so every format hears them as MIDI; the helper's latency is taken
    off the front."""
    events: list[tuple[int, int, int, int]] = []
    for s, n, k, v in notes:
        events += [(s, 0x90, k, v), (s + n, 0x80, k, 0)]
    for frame, semitones in expression.get("bend", []):
        value = max(0, min(16383, round(max(-2.0, min(2.0, semitones)) / 2 * 8192) + 8192))
        events.append((frame, 0xE0, value & 0x7F, value >> 7))
    for frame, depth in expression.get("modulation", []):
        events.append((frame, 0xB0, 1, round(max(0.0, min(1.0, depth)) * 127)))
    events.sort(key=lambda e: (e[0], e[1] == 0x90))
    total = max(s + n for s, n, _, _ in notes) + 2 * rate
    command = [rate_arg.replace("{rate}", str(rate)) for rate_arg in command]
    env = {**os.environ, "QT_QPA_PLATFORM": os.environ.get("QT_QPA_PLATFORM", "offscreen")}
    try:
        proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    except OSError as err:
        raise media.MediaError(f"the plugin host could not start: {err}") from err
    said = _Tail(proc.stderr)
    heard, hung, over = time.monotonic(), False, threading.Event()

    def watch() -> None:
        nonlocal hung
        while not over.wait(1):
            if time.monotonic() - heard > HELPER_SILENCE:
                hung = True
                proc.kill()
                return

    threading.Thread(target=watch, daemon=True).start()
    try:
        head = proc.stdout.read(4) if proc.stdout else b""
        if len(head) < 4:
            reason = [f"it did not start within {HELPER_SILENCE} seconds"] if hung else said.lines()[-1:] or ["it would not start"]
            raise media.MediaError(f"{plugin_name} failed: {reason[0][:300]}")
        latency = max(0, int.from_bytes(head, "little", signed=True))
        block, at, nxt = 4096, 0, 0
        chunks: list[bytes] = []
        silence = bytes(block * 8)
        while at < total + latency:
            n = min(block, total + latency - at)
            heard = time.monotonic()
            mine = []
            while nxt < len(events) and events[nxt][0] < at + n:
                frame, status, d1, d2 = events[nxt]
                mine.append(struct.pack("<IBBBB", max(0, frame - at), status, d1, d2, 0))
                nxt += 1
            proc.stdin.write(struct.pack("<II", n, len(mine)) + b"".join(mine) + silence[: n * 8])
            proc.stdin.flush()
            back = proc.stdout.read(n * 8)
            if len(back) < n * 8:
                raise media.MediaError(f"{plugin_name} did not answer for {HELPER_SILENCE} seconds while playing" if hung else f"{plugin_name} stopped while playing")
            chunks.append(back)
            at += n
        proc.stdin.write(bytes(8))
        proc.stdin.flush()
        _Tail(proc.stdout)  # the instrument's state follows the last block
    except (OSError, BrokenPipeError) as err:
        raise media.MediaError(f"{plugin_name} did not answer for {HELPER_SILENCE} seconds while playing" if hung else f"{plugin_name} stopped while playing: {err}") from err
    finally:
        over.set()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
    import numpy as np

    from .render import wav_float32_stereo

    blocks = [np.frombuffer(c, dtype="<f4").reshape(2, -1) for c in chunks]
    both = np.concatenate(blocks, axis=1)[:, latency:]
    return media.import_wav(f"{label}.wav", wav_float32_stereo(np.ascontiguousarray(both.T).astype("<f4").tobytes(), rate))


def play_instrument(name: str, notes: list[tuple[int, int, int, int]], rate: int, label: str, state: str | None = None, expression: dict | None = None) -> dict:
    """PT-15: notes (first frame, length, key, velocity) played on the instrument `name` (as listed) into new media; a
    CLAP instrument starts from `state` (base64, as its own editor left it) when one is given. v2.39.0: with bend or
    mod wheel changes ({"bend": [(frame, semitones)], "modulation": [(frame, depth)]}) it is played through its live
    helper, which takes them as MIDI."""
    fmt, path, plugin = _installed(name)
    if not plugin.get("instrument"):
        raise media.MediaError(f"{plugin['name']} is not an instrument")
    # the live helper also takes a VST3 or LV2 instrument's saved state, which the offline instrument renders do not
    if notes and (expression or (state and fmt in ("vst3", "lv2"))):
        try:
            given = base64.b64decode(state, validate=True) if state else None
        except ValueError as err:
            raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
        return _play_live(helper_command(fmt, "instrument", path, plugin["name"], given, []), notes, rate, label, expression or {}, plugin["name"])
    with tempfile.TemporaryDirectory(prefix="formwav-instrument-") as tmp:
        listing = Path(tmp) / "notes.txt"
        listing.write_text("".join(f"{s} {n} {k} {v}\n" for s, n, k, v in notes))
        out = Path(tmp) / "out.wav"
        saved = "-"
        if state and fmt == "clap":
            try:
                (Path(tmp) / "in.state").write_bytes(base64.b64decode(state, validate=True))
            except ValueError as err:
                raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
            saved = str(Path(tmp) / "in.state")
        try:
            seconds = max(s + n for s, n, _, _ in notes) / rate + 2.0  # two seconds past the last note-off, for its release
            if fmt == "lv2":
                # an LV2 instrument through fwlv2; a synth whose DSP library loads Qt gets Qt's offscreen platform, as
                # the engine has no window of its own
                env = {**os.environ, "QT_QPA_PLATFORM": os.environ.get("QT_QPA_PLATFORM", "offscreen")}
                done = subprocess.run([lv2_binary(), "instrument", path, str(listing), str(out), str(rate), f"{seconds:g}"], capture_output=True, timeout=900, env=env)
            else:
                done = subprocess.run([*_host(path), "instrument", path, str(listing), str(out), str(rate), f"{seconds:g}", saved], capture_output=True, timeout=900)
        except subprocess.TimeoutExpired as err:
            raise media.MediaError(f"{plugin['name']} did not finish within 15 minutes") from err
        if done.returncode != 0 or not out.is_file():
            reason = (done.stderr or b"").decode(errors="replace").strip().splitlines()[-1:] or [f"exit status {done.returncode}"]
            if done.returncode < 0:
                reason = [f"the plugin crashed (signal {-done.returncode}); formwav is unaffected"]
            raise media.MediaError(f"{plugin['name']} failed: {reason[0][:300]}")
        return media.import_wav(f"{label}.wav", out.read_bytes())


_params: dict[str, list[dict]] = {}


def _installed(name: str) -> tuple[str, str, dict]:
    """plugin:<format>:<path> resolved against the scan: only a plugin the scan found is ever loaded."""
    try:
        _, fmt, path = name.split(":", 2)
    except ValueError as err:
        raise media.MediaError(f"no effect named {name}") from err
    plugin = next((p for p in scan() if p.get("format") == fmt and p.get("path") == path and "error" not in p), None)
    if plugin is None:
        raise media.MediaError(f"no installed {fmt.upper()} plugin at {path} (rescan with GET /api/plugins?refresh=1)")
    return fmt, path, plugin


def params(name: str) -> list[dict]:
    """A plugin's parameters as the Inspector's controls (ids p<id>, beside the Tail control), listed by the host the
    first time they are asked for and kept: never during a scan, which would instantiate every installed plugin."""
    fmt, path, _ = _installed(name)
    if fmt == "lv2":  # AU-27: the control inputs fwlv2 listed, by port index; integer and toggled ones step by 1
        controls = []
        for c in _lv2_listing.get(path, {}).get("controls", [])[:64]:
            lo = c["min"] if c["min"] is not None else 0.0
            hi = c["max"] if c["max"] is not None else max(1.0, lo + 1.0)
            step = 1 if (c.get("integer") or c.get("toggled")) else ((hi - lo) / 1000 if hi > lo else 0.001)
            controls.append({"id": f"p{c['index']}", "label": c["name"] or c["symbol"], "min": lo, "max": hi, "default": c["default"], "unit": "", "step": step})
        return controls
    if name not in _params:
        try:
            done = subprocess.run([*_host(path), "params", fmt, path], capture_output=True, timeout=120)
            if done.returncode != 0:
                return []  # not kept: a failure (an old host, a busy plugin) is asked again next time
            rows = json.loads(done.stdout or b"[]")
        except (subprocess.TimeoutExpired, ValueError, OSError):
            return []
        controls = []
        for r in rows[:64]:
            control = {"id": f"p{r['id']}", "label": r["name"], "min": r["min"], "max": r["max"], "default": r["default"], "unit": ""}
            if r.get("steps", 0) > 0:
                control["step"] = (r["max"] - r["min"]) / r["steps"]
            elif r["max"] > r["min"]:
                control["step"] = (r["max"] - r["min"]) / 1000
            controls.append(control)
        _params[name] = controls
    return _params[name]


#: S17 phase C: the editors open now, by plug-in name, each a fwhost edit run waiting on its window
_editing: dict[str, subprocess.Popen] = {}


def edit(name: str, state: str | None = None, seconds: float = 3600, values: dict | None = None, bus: int | None = None) -> dict:
    """Opens an installed CLAP plug-in's own editor window (X11 on Linux; v2.39.0: Cocoa on macOS, Win32 on Windows,
    and VST3 editors on all three) with its saved state (base64) loaded, and waits until the window is closed or close_editor is called; returns the plug-in's state after editing
    ({"name", "state", "ended"}). Only one editor per plug-in at a time. v2.48.0: when a native output plays the
    plug-in (with this state and, for an insert, these values; on the mix's bus `bus` when given, as two inserts of
    one plug-in at one state are known by the same key), the editor opens on that instance (_edit_live)."""
    fmt, path, plugin = _installed(name)
    if fmt not in ("clap", "vst3") and not (fmt == "lv2" and plugin.get("editor")):
        raise media.MediaError(f"{plugin['name']}: its own editor does not open here")
    if name in _editing or name in _editing_live:
        raise media.MediaError(f"{plugin['name']}'s editor is already open")
    if _outputs:
        try:
            live = _edit_live(name, state, values, seconds, bus)
        except media.MediaError:
            raise
        except ValueError as err:
            raise media.MediaError(f"{plugin['name']}: {err}") from err
        if live is not None:
            return live
    with tempfile.TemporaryDirectory(prefix="formwav-editor-") as tmp:
        given = Path(tmp) / "in.state"
        if state:
            try:
                given.write_bytes(base64.b64decode(state, validate=True))
            except ValueError as err:
                raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
        out = Path(tmp) / "out.state"
        kind = "instrument" if plugin.get("instrument") else "effect"
        if fmt == "lv2":
            # v2.39.0: an LV2 plug-in's X11 editor through fwlv2, its state as lilv's text
            command = [lv2_binary(), "edit", path, str(given) if state else "-", str(out), f"{max(1.0, seconds):g}"]
        else:
            command = [*_host(path), "edit", fmt, path, str(given) if state else "-", str(out), f"{max(1.0, seconds):g}", kind]
        try:
            proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except OSError as err:
            raise media.MediaError(f"the plugin host could not start: {err}") from err
        _editing[name] = proc
        printed, said = _Tail(proc.stdout), _Tail(proc.stderr)
        try:
            # not communicate(): it would close the host's standard input, which the host reads as the app's close
            proc.wait(timeout=seconds + 30)
        except subprocess.TimeoutExpired as err:
            proc.kill()
            raise media.MediaError(f"{plugin['name']}'s editor did not close") from err
        finally:
            _editing.pop(name, None)
        if proc.returncode != 0 or not out.is_file():
            reason = said.lines()[-1:] or [f"exit status {proc.returncode}"]
            if proc.returncode < 0:
                reason = [f"the plugin crashed (signal {-proc.returncode}); formwav is unaffected"]
            raise media.MediaError(f"{plugin['name']}'s editor: {reason[0][:300]}")
        # a plug-in's own editor may print to standard output too (an external one does): the report is the last JSON line
        lines = [line for line in printed.lines() if line.startswith("{")]
        try:
            report = json.loads(lines[-1]) if lines else {}
        except ValueError:
            report = {}
        return {"name": name, "state": base64.b64encode(out.read_bytes()).decode(), "ended": report.get("ended", "")}


#: v2.48.0, issue #59: the native outputs open now (native_audio adds and removes them); a plug-in playing in one of
#: them opens its editor on that instance, so the editor hears what plays and what is set there is heard at once
_outputs: list = []
#: the editors open on a playing instance, by plug-in name: (output, key, state, values) as the instance was asked by
#: (output and key None while it is being found), and those the app asked to close
_editing_live: dict[str, tuple] = {}
_close_live: set[str] = set()
_live_lock = threading.Lock()
_OPEN, _CLOSE, _STATUS, _STATE = 1, 2, 3, 4


def output_opened(out) -> None:
    if out not in _outputs:
        _outputs.append(out)


def output_closed(out) -> None:
    """The output going away: the editors open on its instances are asked to close first, so none waits on it."""
    if out in _outputs:
        _outputs.remove(out)
    for key, held in list(_editing_live.items()):
        if held[0] is out:
            _close_live.add(key)


def held_entry(entry: dict) -> dict:
    """v2.48.0: a mix entry for a plug-in whose editor is open on a playing instance, given the values that instance
    was asked by (when its state is the same), so a mix sent while the editor is open (a value moved in the app's own
    controls) keeps that instance instead of starting the plug-in again; the values set apply once the editor closes."""
    held = _editing_live.get(str(entry.get("name") or ""))
    if not held or (entry.get("state") or None) != (held[2] or None):
        return entry
    return {**entry, "values": held[3]}


def _edit_live(name: str, state: str | None, values: dict | None, seconds: float, bus: int | None = None) -> dict | None:
    """The editor of `name` opened on the instance a native output plays (a bus insert with this state and these
    values, on bus `bus` when given; a note clip's instrument or the keyboard's, known by the plug-in and this state),
    until its window is closed or close_editor; its state after editing, the helper then known by that state so the mix
    keeps it. None when nothing plays it in a helper (after a CLAP insert hosted in the engine was moved into one), or
    when the editor would not open on that instance: a separate copy is then opened."""
    import formwav_dsp as core

    fmt, path, plugin = _installed(name)
    raw = state or ""
    if plugin.get("instrument"):
        keys, insert, where = [json.dumps([name, raw])], None, None
    else:
        ipath, istate, ivals = live_insert({"name": name, "state": state, "values": values or {}})
        keys, insert, where = [core.plugin_key(ipath, istate, ivals)], (ipath, istate, ivals), bus
    with _live_lock:
        if name in _editing_live:
            raise media.MediaError(f"{plugin['name']}'s editor is already open")
        _editing_live[name] = (None, None, state, values or {})
    try:
        for out in list(_outputs):
            found = next((k for k in keys if out.helper_control(k, _STATUS, where) is not None), None)
            if found is None and insert and not insert[0].startswith("helper:"):
                argv = helper_command(fmt, "effect", path, plugin["name"], insert[1], insert[2])
                if out.insert_to_helper(keys[0], json.dumps(argv), where):
                    found = keys[0]
            if found is None:
                continue
            opened = out.helper_control(found, _OPEN, where)
            if opened is None:
                continue
            code, why = opened
            if code == 2:
                raise media.MediaError(f"{plugin['name']}'s editor is already open")
            if code < 0:
                print(f"formwav: {plugin['name']}'s editor did not open on the playing instance ({bytes(why).decode(errors='replace')[:300]}); a separate copy opens", file=sys.stderr)
                return None
            _editing_live[name] = (out, found, state, values or {})
            ended, got = "time", None
            try:
                deadline = time.monotonic() + max(1.0, seconds)
                while time.monotonic() < deadline:
                    time.sleep(0.1)
                    if name in _close_live:
                        ended = "closed from the app"
                        break
                    if out.editor_closed(found, where) is not False:
                        ended = "window closed"
                        break
                got = out.helper_control(found, _STATE, where)
            except ValueError as err:
                raise media.MediaError(f"{plugin['name']}: {err}") from err
            finally:
                try:
                    out.helper_control(found, _CLOSE, where)
                except ValueError:
                    pass
            if got is None:
                raise media.MediaError(f"{plugin['name']} stopped playing while its editor was open")
            encoded = base64.b64encode(bytes(got[1])).decode()
            if insert:
                npath, nstate, nvals = live_insert({"name": name, "state": encoded, "values": values or {}})
                out.rekey(found, core.plugin_key(npath, nstate, nvals), where)
            else:
                out.rekey(found, json.dumps([name, encoded]))
            return {"name": name, "state": encoded, "ended": ended, "live": True}
        return None
    finally:
        _editing_live.pop(name, None)
        _close_live.discard(name)


def close_editor(name: str | None = None) -> int:
    """Asks the open editor of `name` (every open one without a name) to close; how many were asked."""
    asked = 0
    for key in list(_editing_live):
        if name is None or key == name:
            _close_live.add(key)
            asked += 1
    for key, proc in list(_editing.items()):
        if name is None or key == name:
            try:
                if proc.stdin:
                    proc.stdin.write(b"close\n")
                    proc.stdin.flush()
                asked += 1
            except OSError:
                pass
    return asked


def live_insert(entry: dict) -> tuple[str, bytes | None, list[tuple[int, float]]]:
    """S17: a track's plug-in insert ({"name": "plugin:clap:<path>", "state": base64, "values": {"p<id>": value}}) as the
    core hosts it live: (path, saved state, [(parameter id, value)]). Only a plug-in the scan found is loaded: a CLAP
    plug-in in the engine's own process (native output, exports), a crash there being the engine's; v2.39.0: a VST3,
    Audio Unit or LV2 plug-in in a helper process, its path then `helper:` and the helper's command as JSON."""
    name = str(entry.get("name") or "")
    fmt, path, plugin = _installed(name)
    raw = entry.get("state")
    try:
        state = base64.b64decode(raw, validate=True) if isinstance(raw, str) and raw else None
    except ValueError as err:
        raise media.MediaError(f"{plugin['name']}: its saved state is not base64") from err
    given = entry.get("values") if isinstance(entry.get("values"), dict) else {}
    values = [(int(k[1:]), float(v)) for k, v in given.items() if isinstance(k, str) and k.startswith("p") and k[1:].isdigit() and isinstance(v, (int, float))]
    if fmt == "clap" and not _execstack(path):
        return path, state, values
    # v2.39.0: VST3, Audio Unit and LV2 inserts play live in a helper process (the core's helper.rs), so a crash there
    # is the helper's
    return "helper:" + json.dumps(helper_command(fmt, "effect", path, plugin["name"], state, values)), state, values


def insert_label(path: str) -> str:
    """The name of the plug-in an insert's path (live_insert's first value) stands for, for a message about it."""
    words = json.loads(path[7:]) if path.startswith("helper:") else [path]
    return next((p["name"] for p in scan() if p.get("path") in words and "error" not in p), path)


_states_tidied = False


def _state_file(state: bytes | None) -> str:
    """A saved state as a file a helper reads ("-" for none), under its content's hash in the data folder, readable by
    this user alone; one not used for a day goes when a later engine first needs the folder."""
    global _states_tidied
    if not state:
        return "-"
    folder = data_dir() / "plugin-states"
    folder.mkdir(parents=True, exist_ok=True)
    if not _states_tidied:
        _states_tidied = True
        for old in folder.iterdir():
            try:
                if time.time() - old.stat().st_mtime > 86400:
                    old.unlink()
            except OSError:
                continue
    path = folder / (hashlib.sha256(state).hexdigest()[:32] + ".state")
    if path.is_file():
        os.utime(path)
    else:
        media._write_atomic(path, state)
    return str(path)


def helper_command(fmt: str, kind: str, path: str, label: str, state: bytes | None, values: list[tuple[int, float]]) -> list[str]:
    """v2.39.0: the command line of the helper that hosts a plug-in live (`{rate}` filled in by the core): fwlv2 for
    LV2 (values as port=value), fwhost for the rest (values as `{"<id>": value}`)."""
    if fmt == "lv2":
        # a synth whose DSP library loads Qt gets Qt's offscreen platform from fwlv2 live itself (v2.48.0: not from this
        # process's environment, which every helper and editor inherited, so a Qt editor opened on the instance shows)
        saved =[f"@{_state_file(state)}"] if state else []
        return [lv2_binary(), "live", kind, path, "{rate}", *saved, *(f"{i}={v:g}" for i, v in values)]
    if fmt not in ("vst3", "au", "clap"):
        raise media.MediaError(f"{label}: {fmt.upper()} plug-ins do not play live; render it onto the clip instead")
    return [*_host(path), "live", fmt, kind, path, "{rate}", _state_file(state), json.dumps({str(i): v for i, v in values})]


def apply(media_id: str, name: str, params: dict | None = None) -> dict:
    """Renders a stored media file through the plugin `name` (plugin:<format>:<path>, as listed) into new media, with
    any parameter values chosen in its controls (p<id>) set at its first sample. S17, CLAP plugins: `state` (base64,
    as a previous render returned it) is loaded before the render, `automation` ({"p<id>": [[seconds, value], ...]})
    moves parameters along the clip, and the plugin and its state after the render come back as `plugin` ({"name",
    "state"}), which the interface keeps on the media it made, so the session saves it."""
    fmt, path, plugin = _installed(name)
    values = {k[1:]: float(v) for k, v in (params or {}).items() if k.startswith("p") and k[1:].isdigit()}
    tail = max(0.0, min(10.0, float((params or {}).get("tail", 0) or 0)))
    state = (params or {}).get("state")
    automation = (params or {}).get("automation") or {}
    if (state or automation) and fmt not in ("clap", "vst3"):
        raise media.MediaError(f"{plugin['name']}: automation and saved state are kept for CLAP and VST3 plugins only")
    info = media.media_info(media_id)
    rate = int(info.get("sampleRate") or 48000)
    source = media.media_dir() / f"{media_id}.wav"
    with tempfile.TemporaryDirectory(prefix="formwav-plugin-") as tmp:
        out = Path(tmp) / "out.wav"
        saved = Path(tmp) / "out.state"
        try:
            if fmt == "lv2":  # AU-27: fwlv2, controls by port index, the tail as seconds of silence after the clip
                command = [lv2_binary(), "run", path, str(source), str(out), "--tail", f"{tail:g}"] + [f"{k}={v:g}" for k, v in values.items()]
            else:
                command = [*_host(path), "process", fmt, path, str(source), str(out), f"{tail:g}", json.dumps(values)]
                if fmt in ("clap", "vst3"):
                    lines =[f"{max(0, round(float(t) * rate))} {k[1:]} {float(v):g}" for k, pts in automation.items() if k.startswith("p") and k[1:].isdigit() for t, v in pts]
                    auto_file = Path(tmp) / "automation.txt"
                    auto_file.write_text("\n".join(lines))
                    state_file = Path(tmp) / "in.state"
                    if state:
                        state_file.write_bytes(base64.b64decode(state))
                    command += [str(auto_file) if lines else "-", str(state_file) if state else "-", str(saved)]
            done = subprocess.run(command, capture_output=True, timeout=900)
        except subprocess.TimeoutExpired as err:
            raise media.MediaError(f"{plugin['name']} did not finish within 15 minutes") from err
        if done.returncode != 0 or not out.is_file():
            reason = (done.stderr or b"").decode(errors="replace").strip().splitlines()[-1:] or [f"exit status {done.returncode}"]
            if done.returncode < 0:
                reason = [f"the plugin crashed (signal {-done.returncode}); formwav is unaffected"]
            raise media.MediaError(f"{plugin['name']} failed: {reason[0][:300]}")
        stem = str(info.get("name", "clip")).rsplit(".", 1)[0]
        made = media.import_wav(f"{stem} ({plugin['name']}).wav", out.read_bytes())
        if saved.is_file() and saved.stat().st_size:
            made = {**made, "plugin": {"name": name, "state": base64.b64encode(saved.read_bytes()).decode()}}
        return made


# PT-24: ARA plug-ins, hosted through their CLAP binding by formwav-host (fwhost ara-check, ara-store, ara-render)
_ara: dict[str, dict] = {}


def ara_plugins(refresh: bool = False) -> list[dict]:
    """The installed CLAP plug-ins that offer ARA: each one the scan found asked once (fwhost ara-check, kept until a
    refresh), named plugin:clap:<path> as the other plug-ins are, with what it can analyze."""
    found = []
    for p in scan(refresh):
        if p.get("format") != "clap" or "error" in p:
            continue
        path = p["path"]
        if refresh or path not in _ara:
            try:
                done = subprocess.run([host_binary(), "ara-check", path], capture_output=True, timeout=60)
                _ara[path] = json.loads(done.stdout or b"{}") if done.returncode == 0 else {}
            except (media.MediaError, subprocess.TimeoutExpired, ValueError, OSError):
                _ara[path] = {}
        info = _ara[path]
        if info.get("ara") and info.get("factories"):
            f = info["factories"][0]
            found.append({"name": f"plugin:clap:{path}", "label": f.get("name") or p.get("name"), "version": f.get("version"), "manufacturer": f.get("manufacturer"), "analyzable": f.get("analyzable", []), "archiveId": f.get("document_archive_id")})
    return found


def _ara_run(command: list[str], label: str) -> subprocess.CompletedProcess:
    try:
        done = subprocess.run(command, capture_output=True, timeout=900)
    except subprocess.TimeoutExpired as err:
        raise media.MediaError(f"{label} did not finish within 15 minutes") from err
    if done.returncode != 0:
        reason = (done.stderr or b"").decode(errors="replace").strip().splitlines()[-1:] or [f"exit status {done.returncode}"]
        if done.returncode < 0:
            reason = [f"the plug-in crashed (signal {-done.returncode}); formwav is unaffected"]
        raise media.MediaError(f"{label} failed: {reason[0][:300]}")
    return done


def _ara_installed(name: str) -> tuple[str, str]:
    """An ARA plug-in the scan found (plugin:clap:<path>): only those are ever loaded."""
    match = next((a for a in ara_plugins() if a["name"] == name), None)
    if match is None:
        raise media.MediaError(f"no installed ARA plug-in named {name} (rescan with GET /api/ara/plugins?refresh=1)")
    return name.split(":", 2)[2], match["label"]


def ara_analyze(media_id: str, name: str) -> dict:
    """The media analyzed by the ARA plug-in, which then stores its state: the notes it found, and its archive (base64,
    its format's id first) for the session to keep on the clip, so the plug-in's state comes back with the session."""
    path, label = _ara_installed(name)
    media.media_info(media_id)
    source = media.media_dir() / f"{media_id}.wav"
    with tempfile.TemporaryDirectory(prefix="formwav-ara-") as tmp:
        archive = Path(tmp) / "state.archive"
        done = _ara_run([host_binary(), "ara-store", path, str(source), str(archive)], label)
        result = json.loads(done.stdout or b"{}")
        return {"notes": len(result.get("notes", [])), "archiveId": result.get("archive_id", ""), "archive": base64.b64encode(archive.read_bytes()).decode()}


def ara_render(media_id: str, name: str, archive: str | None = None) -> dict:
    """The media rendered by the ARA plug-in as its playback renderer into new media, its state first restored from the
    archive the session keeps (so its edits are what is heard)."""
    path, label = _ara_installed(name)
    info = media.media_info(media_id)
    source = media.media_dir() / f"{media_id}.wav"
    with tempfile.TemporaryDirectory(prefix="formwav-ara-") as tmp:
        out = Path(tmp) / "out.wav"
        command = [host_binary(), "ara-render", path, str(source), str(out)]
        if archive:
            state = Path(tmp) / "state.archive"
            try:
                state.write_bytes(base64.b64decode(archive, validate=True))
            except ValueError as err:
                raise media.MediaError("the clip's ARA archive is not valid base64") from err
            command.append(str(state))
        _ara_run(command, label)
        stem = str(info.get("name", "clip")).rsplit(".", 1)[0]
        return media.import_wav(f"{stem} ({label} ARA).wav", out.read_bytes())
