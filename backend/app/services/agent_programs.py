"""The agent programs formwav can run in a terminal tab: Claude Code, Codex, Cursor's agent, Antigravity (Google's agy)
and Grok (xAI's grok, Grok Build).

status() answers in one call which of them are on this computer, each with its version, whether it is signed in when
that can be told without a model call, and the line that installs it. Codex, Cursor, Antigravity and Grok tabs get a token of
their own in the child's environment (FORMWAV_INAPP_TOKEN, with FORMWAV_MCP_URL beside it), never on a command line, and
the token ends when the tab is closed. configure() leaves a small file in the agent folder that names formwav's MCP
server through those two variables, so the file itself holds no secret. Antigravity reads its servers from a file that
cannot name a variable, so write_tab_entry() puts the tab's own entry there and remove_tab_entry() takes it out at close;
Grok reads a project's .mcp.json (Claude Code's format), which gets the tab's entry the same way, in a folder of its own.
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import time
from pathlib import Path

from . import agent_lookup, claude_code

TOKEN_VAR = "FORMWAV_INAPP_TOKEN"
URL_VAR = "FORMWAV_MCP_URL"
MARK = "# written by formwav for its Codex tab; formwav rewrites this file each time the tab opens"
CLAUDE_INSTALL = agent_lookup.install("claude")
# the suite's agent dock (contract C3): xAI's terminal agent is shown as Grok Build, and OpenCode and Ollama join
agent_lookup.register("grok", "Grok Build", ("grok",), **{k: v for k, v in agent_lookup.PROGRAMS["grok"].items() if k not in ("title", "names")})
agent_lookup.register("opencode", "OpenCode", ("opencode",), setting="opencodeBin", install="curl -fsSL https://opencode.ai/install | bash",
                      install_windows="npm install -g opencode-ai", home=(".opencode/bin",), windows=("roaming:npm",))
agent_lookup.register("ollama", "Ollama", ("ollama",), setting="ollamaBin", install="curl -fsSL https://ollama.com/install.sh | sh",
                      install_windows="irm https://ollama.com/install.ps1 | iex", windows=("local:Programs/Ollama",))
PROGRAMS = {
    "codex": {"bin": "codex", "title": "Codex", "install": agent_lookup.install("codex")},
    "cursor": {"bin": "cursor-agent", "title": "Cursor", "install": agent_lookup.install("cursor")},
    "antigravity": {"bin": "agy", "title": "Antigravity", "install": agent_lookup.install("antigravity")},
    "grok": {"bin": "grok", "title": "Grok Build", "install": agent_lookup.install("grok")},
    "opencode": {"bin": "opencode", "title": "OpenCode", "install": agent_lookup.install("opencode")},
    "ollama": {"bin": "ollama", "title": "Ollama", "install": agent_lookup.install("ollama")},
}
OWN_FOLDER = ("antigravity", "grok")
TAB_ENTRY = claude_code.TAB_ENTRY
TAB_HEADER = "x-formwav-inapp"
_status: dict = {"at": 0.0, "value": None}


def title(kind: str) -> str:
    return "Claude Code" if kind == "claude" else PROGRAMS[kind]["title"]


def forget() -> None:
    agent_lookup.forget()
    _status["value"] = None
    claude_code._info["value"] = None


def find(kind: str) -> str | None:
    return claude_code.located(kind).path


def said(found: agent_lookup.Found) -> str:
    return agent_lookup.sentence(found, PROGRAMS[found.program]["install"], claude_code.OTHERWISE)


def missing(kind: str) -> str:
    return said(claude_code.located(kind))


def _claude_signed_in(path: str) -> bool | None:
    if os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"):
        return True
    try:
        out = agent_lookup.run([path, "auth", "status"], claude_code.child_env(path), claude_code.CHECK_WAIT)
        data = json.loads(out.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return bool(data["loggedIn"]) if isinstance(data, dict) and "loggedIn" in data else None


def status(fresh: bool = False) -> dict:
    if not fresh and _status["value"] is not None and time.monotonic() - _status["at"] < 60:
        return _status["value"]
    claude = claude_code.located("claude", fresh)
    out = {"claude": agent_lookup.answer(claude, CLAUDE_INSTALL, claude_code.OTHERWISE) | {"signedIn": _claude_signed_in(claude.path) if claude.state == "runs" else None, "install": CLAUDE_INSTALL, "title": "Claude Code"}}
    for kind, program in PROGRAMS.items():
        found = claude_code.located(kind, fresh)
        out[kind] = agent_lookup.answer(found, program["install"], claude_code.OTHERWISE) | {"signedIn": None, "install": program["install"], "title": program["title"]}
    if not out["ollama"].get("installed"):
        address = ollama_address()
        if address and _answers(address):
            out["ollama"]["finding"] = "server"
            out["ollama"]["said"] = f"No ollama program here, but an Ollama server answers at {address}: choose Ollama as the agent's provider in Preferences, Keys and Models to use it."
    _status.update(at=time.monotonic(), value=out)
    return out


def _ollama_entry() -> dict:
    from .. import providers

    return providers.find(providers.stored(), "ollama") or {}


def ollama_address() -> str:
    return str(_ollama_entry().get("base_url") or "")


def ollama_model() -> str:
    return str(_ollama_entry().get("model") or "")


def _answers(base: str) -> bool:
    import urllib.request

    try:
        with urllib.request.urlopen(base.rstrip("/") + "/models", timeout=1.5) as r:
            return r.status < 500
    except OSError:
        return False


def _keep(path: Path, text: str, ours) -> bool:
    try:
        if path.exists() and not ours(path.read_text(encoding="utf-8")):
            return False
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(text)
        os.chmod(path, 0o600)
    except (OSError, ValueError):
        return False
    return True


def configure(kind: str, base: str, folder: Path) -> bool:
    if kind == "opencode":
        text = json.dumps({"$schema": "https://opencode.ai/config.json", "mcp": {"formwav_tab": {"type": "remote", "url": "{env:%s}" % URL_VAR, "headers": {"x-formwav-inapp": "{env:%s}" % TOKEN_VAR}, "enabled": True}}}, indent=2) + "\n"
        return _keep(folder / "opencode.json", text, lambda found: found == text)
    if kind == "cursor":
        text = json.dumps({"mcpServers": {"formwav_tab": {"url": "${env:%s}" % URL_VAR, "headers": {"x-formwav-inapp": "${env:%s}" % TOKEN_VAR}}}}, indent=2) + "\n"
        return _keep(folder / ".cursor" / "mcp.json", text, lambda found: found == text)
    text = f'{MARK}\n[mcp_servers.formwav_tab]\nurl ={json.dumps(base + "/mcp")}\nenv_http_headers = {{ "x-formwav-inapp" = "{TOKEN_VAR}" }}\n'
    return _keep(folder / ".codex" / "config.toml", text, lambda found: found.startswith(MARK))


def _tab_file(folder: Path, kind: str = "antigravity") -> Path:
    return folder / ".mcp.json" if kind == "grok" else folder / ".agents" / "mcp_config.json"


def _tabs_root(kind: str = "antigravity") -> Path:
    from ..core.paths import data_dir

    return data_dir() / "agent-tabs" / kind


def tab_folder(kind: str = "antigravity") -> Path:
    folder = _tabs_root(kind) / secrets.token_hex(8)
    folder.mkdir(parents=True, exist_ok=False)
    return folder


def drop_tab_folder(folder: Path, kind: str = "antigravity") -> None:
    if folder.parent != _tabs_root(kind):
        return
    path = _tab_file(folder, kind)
    try:
        if _servers(path) in ({}, {"mcpServers": {}}):
            path.unlink(missing_ok=True)
    except OSError:
        return
    for empty in dict.fromkeys((path.parent, folder)):
        try:
            empty.rmdir()
        except OSError:
            return


def _servers(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}") if path.exists() else {}
    except ValueError:
        data = None
    if not isinstance(data, dict) or not isinstance(data.get("mcpServers", {}), dict):
        raise OSError(f"{path} is not an MCP servers file formwav can read, so it was left alone")
    return data


def _replace(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + f".part-{os.getpid()}")
    with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as out:
        out.write(json.dumps(data, indent=2) + "\n")
    os.replace(part, path)


def write_tab_entry(folder: Path, base: str, token: str, kind: str = "antigravity") -> None:
    """An Antigravity tab's own entry, formwav_tab, in the agent folder's .agents/mcp_config.json, or a Grok tab's in its
    .mcp.json: the engine's address and the tab's token. Every other entry and key in the file is kept; the file is
    replaced whole and is the user's alone."""
    path = _tab_file(folder, kind)
    data = _servers(path)
    entry = {"type": "http", "url": f"{base}/mcp"} if kind == "grok" else {"serverUrl": f"{base}/mcp"}
    data.setdefault("mcpServers", {})[TAB_ENTRY] = entry | {"headers": {TAB_HEADER: token}}
    _replace(path, data)


def remove_tab_entry(folder: Path, token: str, kind: str = "antigravity") -> None:
    """Takes the tab's entry out when the tab closes, only while it still carries this tab's token; nothing else is touched."""
    path = _tab_file(folder, kind)
    try:
        data = _servers(path)
        entry = data.get("mcpServers", {}).get(TAB_ENTRY)
        if not isinstance(entry, dict) or (entry.get("headers") or {}).get(TAB_HEADER) != token:
            return
        del data["mcpServers"][TAB_ENTRY]
        _replace(path, data)
    except (OSError, ValueError):
        return
