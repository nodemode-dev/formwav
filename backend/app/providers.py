"""The in-app agent's language-model provider (the suite's provider setting, contract C2): OpenCode, OpenCode Go,
Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio and custom OpenAI-compatible providers, kept in the
engine's settings.json under `providers`. Keys go in the engine's own key store (services/secrets.py: the system's
password store, else a file only the user can read) under `provider:<id>`; Anthropic's is the ANTHROPIC_API_KEY that
Preferences already keeps. A key is sent only to its provider's address, and only over https or to this computer.

The page runs the agent's loop with the Messages API's shapes; `step` answers one turn in those shapes whatever the
provider speaks: chat completions, OpenAI's responses (OpenCode's gpt- models) or messages. Standard library only.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from dataclasses import dataclass

from .services import secrets

ANTHROPIC_VERSION = "2023-06-01"
OPENCODE_EARLIER = "https://opencode.ai/zen/v1"
OPENCODE_MESSAGES = "https://opencode.ai/inference/anthropic/v1/messages"
OPENCODE_MODELS = "https://opencode.ai/inference/v1/models"
PLAIN_ID = re.compile(r"^[A-Za-z0-9-]{1,48}$")
SETTINGS_KEY = "providers"


@dataclass(frozen=True)
class Preset:
    id: str
    name: str
    base_url: str
    local: bool


PRESETS = (
    Preset("opencode-zen", "OpenCode", "https://opencode.ai/inference/openai/v1", False),
    Preset("opencode-go", "OpenCode Go", "https://opencode.ai/zen/go/v1", False),
    Preset("anthropic", "Anthropic", "https://api.anthropic.com/v1", False),
    Preset("openai", "OpenAI", "https://api.openai.com/v1", False),
    Preset("xai", "xAI", "https://api.x.ai/v1", False),
    Preset("google", "Google", "https://generativelanguage.googleapis.com/v1beta/openai", False),
    Preset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", False),
    Preset("ollama", "Ollama", "http://127.0.0.1:11434/v1", True),
    Preset("lmstudio", "LM Studio", "http://127.0.0.1:1234/v1", True),
)


class ProviderError(RuntimeError):
    pass


def preset(pid: str) -> Preset | None:
    return next((p for p in PRESETS if p.id == pid), None)


def key_ref(pid: str) -> str:
    return f"provider:{pid}"


def secret_name(pid: str) -> str:
    return "ANTHROPIC_API_KEY" if pid == "anthropic" else key_ref(pid)


def _entry(p: Preset) -> dict:
    return {"id": p.id, "kind": "preset", "name": p.name, "base_url": p.base_url, "model": "", "key_ref": key_ref(p.id)}


def defaults() -> dict:
    return {"active": PRESETS[0].id, "list": [_entry(p) for p in PRESETS]}


def _allowed(base: str, local: bool) -> bool:
    return base.startswith("https://") or (local and base.startswith("http://"))


def _loopback(base: str) -> bool:
    return bool(re.match(r"^http://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)", base))


def _local(p: dict) -> bool:
    known = preset(str(p.get("id")))
    return p.get("kind") == "custom" or bool(known and known.local)


def normalised(raw: object) -> dict:
    data = raw if isinstance(raw, dict) else {}
    seen: list[str] = []
    out: list[dict] = []
    for p in data.get("list") or []:
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "")
        known = preset(pid)
        if not PLAIN_ID.match(pid) or pid in seen or (p.get("kind") != "custom" and not known):
            continue
        seen.append(pid)
        row = {"id": pid, "kind": "custom", "name": str(p.get("name") or "").strip()[:80], "base_url": str(p.get("base_url") or "").strip().rstrip("/"),
               "model": str(p.get("model") or "").strip()[:200], "key_ref": key_ref(pid)}
        if known:
            row["kind"], row["name"] = "preset", known.name
            if (not known.local or not row["base_url"]) and not (pid == "opencode-zen" and row["base_url"] == OPENCODE_EARLIER):
                row["base_url"] = known.base_url
        out.append(row)
    out.extend(_entry(p) for p in PRESETS if p.id not in seen)
    active = str(data.get("active") or "")
    return {"active": active if any(p["id"] == active for p in out) else PRESETS[0].id, "list": out}


def check(data: dict) -> None:
    for p in data["list"]:
        if p["base_url"] and not _allowed(p["base_url"], _local(p)):
            raise ProviderError(f"{p['name']}'s address must start with https:// (or http:// for a provider on your own network)")
        if p["kind"] == "custom" and not p["name"]:
            raise ProviderError("a custom provider needs a name")


def find(data: dict, pid: str | None = None) -> dict | None:
    want = pid or data.get("active")
    return next((p for p in data["list"] if p["id"] == want), None)


def stored() -> dict:
    """The setting as kept; on first run the agent's earlier setting (Anthropic, with the model chosen in Preferences)
    becomes the active entry, so the agent goes on as it was."""
    kept = secrets._settings().get(SETTINGS_KEY)
    data = normalised(kept) if isinstance(kept, dict) else defaults()
    if not isinstance(kept, dict):
        data["active"] = "anthropic"
        save(data)
    find(data, "anthropic")["model"] = secrets.agent_model()
    return data


def save(data: dict) -> dict:
    found = secrets._settings()
    found[SETTINGS_KEY] = data
    with secrets._lock:
        secrets.data_dir().mkdir(parents=True, exist_ok=True)
        secrets._write(secrets.data_dir() / "settings.json", found)
    return data


def key_set(pid: str, key: str) -> str:
    if not PLAIN_ID.match(pid):
        raise ProviderError(f"{pid!r} is not a provider id")
    try:
        return secrets.put(secret_name(pid), key)
    except ValueError as err:
        raise ProviderError(str(err)) from None


def key_clear(pid: str) -> None:
    if PLAIN_ID.match(pid):
        secrets.delete(secret_name(pid))


def _key(pid: str) -> str:
    return secrets.get(secret_name(pid))


def key_views(data: dict) -> list[dict]:
    return [{"id": p["id"], **secrets.summary(secret_name(p["id"]))} for p in data["list"]]


def _url(p: dict, path: str) -> str:
    """OpenCode's current addresses: its models list and its Anthropic-native models live beside the OpenAI-compatible
    base, not under it; a setting kept with the earlier /zen/v1 base uses that base for everything, as it still answers."""
    if p["id"] == "opencode-zen" and p["base_url"].startswith("https://opencode.ai/inference/"):
        if path == "/models":
            return OPENCODE_MODELS
        if path == "/messages":
            return OPENCODE_MESSAGES
    return p["base_url"] + path


def _request(p: dict, method: str, path: str, body: dict | None = None, timeout: float = 120) -> dict:
    base = p.get("base_url") or ""
    if not base or not _allowed(base, _local(p)):
        raise ProviderError(f"{p['name']} has no usable address; set it in Preferences, Keys and Models")
    key = _key(p["id"])
    if key and not base.startswith("https://") and not _loopback(base):
        raise ProviderError(f"formwav sends {p['name']}'s key only over https or to this computer; change the address to https://")
    headers = {"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "formwav"}
    if p["id"] == "anthropic" or path == "/messages":
        headers["anthropic-version"] = ANTHROPIC_VERSION
    if key:
        if p["id"] == "anthropic":
            headers["x-api-key"] = key
        else:
            headers["Authorization"] = f"Bearer {key}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(_url(p, path), data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            text = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
            err = parsed.get("error")
            message = err.get("message") if isinstance(err, dict) else err
        except ValueError:
            message = None
        if exc.code in (401, 403) and p["id"] == "anthropic":
            secrets.refused("ANTHROPIC_API_KEY")
        raise ProviderError(f"{p['name']} answered {exc.code}: {message or raw[:240]}") from None
    except (urllib.error.URLError, OSError) as exc:
        raise ProviderError(f"{p['name']} could not be reached: {exc}") from None
    try:
        return json.loads(text)
    except ValueError as exc:
        raise ProviderError(f"{p['name']} answered with something that is not JSON ({exc})") from None


_models: dict[str, list[dict]] = {}


def _says_anthropic(entry: dict) -> bool:
    api = entry.get("api")
    if entry.get("recommended_api") == "messages" or (isinstance(api, dict) and "messages" in api):
        return True
    return any("anthropic" in str(entry.get(k) or "").lower() for k in ("owned_by", "provider", "type", "format"))


def models(p: dict) -> list[dict]:
    body = _request(p, "GET", "/models", timeout=20)
    rows = body.get("data") or body.get("models") or []
    out = {}
    for m in rows if isinstance(rows, list) else []:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("id") or m.get("name") or "").removeprefix("models/")
        if mid:
            out[mid] = {"id": mid, "messages": p["id"] == "anthropic" or _says_anthropic(m)}
    listed = sorted(out.values(), key=lambda m: m["id"])
    _models[p["base_url"]] = listed
    return listed


def wire(p: dict, model: str) -> str:
    if p["id"] == "anthropic":
        return "messages"
    if p["id"] != "opencode-zen":
        return "chat-completions"
    if model.startswith("gpt-"):
        return "responses"
    listed = _models.get(p["base_url"])
    if listed is None:
        try:
            listed = models(p)
        except ProviderError:
            listed = []
    return "messages" if any(m["id"] == model and m["messages"] for m in listed) else "chat-completions"


def _args(raw: object) -> dict:
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(str(raw or "{}"))
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def _blocks(content: object) -> list[dict]:
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    return [b for b in content or [] if isinstance(b, dict)] if isinstance(content, list) else []


def _text(content: object) -> str:
    return "\n".join(b.get("text", "") if b.get("type") == "text" else f"[{b.get('type')}]" for b in _blocks(content))


def _chat_messages(system: str, messages: list) -> list[dict]:
    out: list[dict] = [{"role": "system", "content": system}] if system else []
    for m in messages:
        if not isinstance(m, dict):
            continue
        blocks = _blocks(m.get("content"))
        text = "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        if m.get("role") == "assistant":
            calls = [{"id": b.get("id"), "type": "function", "function": {"name": b.get("name"), "arguments": json.dumps(b.get("input") or {})}} for b in blocks if b.get("type") == "tool_use"]
            said: dict = {"role": "assistant", "content": text or None}
            if calls:
                said["tool_calls"] = calls
            out.append(said)
            continue
        out.extend({"role": "tool", "tool_call_id": b.get("tool_use_id"), "content": _text(b.get("content"))} for b in blocks if b.get("type") == "tool_result")
        if text:
            out.append({"role": "user", "content": text})
    return out


def _responses_input(messages: list) -> list[dict]:
    items: list[dict] = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = "assistant" if m.get("role") == "assistant" else "user"
        for b in _blocks(m.get("content")):
            kind = b.get("type")
            if kind == "text":
                items.append({"role": role, "content": b.get("text", "")})
            elif kind == "tool_use":
                items.append({"type": "function_call", "call_id": b.get("id"), "name": b.get("name"), "arguments": json.dumps(b.get("input") or {})})
            elif kind == "tool_result":
                items.append({"type": "function_call_output", "call_id": b.get("tool_use_id"), "output": _text(b.get("content"))})
    return items


def step(p: dict, body: dict) -> dict:
    """One turn of the agent's conversation (system, messages and tools as the Messages API takes them) sent to `p`,
    answered as the Messages API answers: content blocks of text and tool_use, and stop_reason."""
    model = p.get("model") or ""
    if not model:
        raise ProviderError(f"choose a model for {p['name']} in Preferences, Keys and Models")
    system = str(body.get("system") or "")
    messages = body.get("messages") if isinstance(body.get("messages"), list) else []
    tools = [t for t in body.get("tools") or [] if isinstance(t, dict) and t.get("name")]
    way = wire(p, model)
    if way == "messages":
        return _request(p, "POST", "/messages", {"model": model, "max_tokens": int(body.get("max_tokens", 2048)), "system": system, "messages": messages, "tools": tools})
    content: list[dict] = []
    if way == "responses":
        specs = [{"type": "function", "name": t["name"], "description": t.get("description", ""), "parameters": t.get("input_schema") or {"type": "object"}} for t in tools]
        reply = _request(p, "POST", "/responses", {"model": model, "instructions": system, "input": _responses_input(messages), "tools": specs})
        for o in reply.get("output") or []:
            if not isinstance(o, dict):
                continue
            if o.get("type") == "message":
                content.extend({"type": "text", "text": c.get("text", "")} for c in o.get("content") or [] if isinstance(c, dict) and c.get("type") in ("output_text", "text"))
            elif o.get("type") == "function_call":
                content.append({"type": "tool_use", "id": o.get("call_id"), "name": o.get("name"), "input": _args(o.get("arguments"))})
    else:
        specs = [{"type": "function", "function": {"name": t["name"], "description": t.get("description", ""), "parameters": t.get("input_schema") or {"type": "object"}}} for t in tools]
        reply = _request(p, "POST", "/chat/completions", {"model": model, "messages": _chat_messages(system, messages), **({"tools": specs} if specs else {})})
        message = ((reply.get("choices") or [{}])[0]).get("message")
        if not isinstance(message, dict):
            raise ProviderError(f"{p['name']} gave no answer")
        if message.get("content"):
            content.append({"type": "text", "text": str(message["content"])})
        for c in message.get("tool_calls") or []:
            fn = c.get("function") or {}
            if c.get("id") and fn.get("name"):
                content.append({"type": "tool_use", "id": c["id"], "name": fn["name"], "input": _args(fn.get("arguments"))})
    return {"role": "assistant", "content": content, "stop_reason": "tool_use" if any(c["type"] == "tool_use" for c in content) else "end_turn"}
