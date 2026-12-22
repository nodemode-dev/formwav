"""formwav's MCP server on standard input and output with no MCP SDK, for the packaged engine: the SDK needs a newer Starlette than the engine's FastAPI."""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import sys
import time
import typing
import urllib.error
import urllib.request
from pathlib import Path

from pydantic import BaseModel, ConfigDict, ValidationError, create_model

PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
OPEN_LIMIT = 60
LOOK_LIMIT = 2


class ToolError(Exception):
    pass


def ToolAnnotations(**hints) -> dict:
    return {"".join(word if at == 0 else word.capitalize() for at, word in enumerate(name.split("_"))): value for name, value in hints.items()}


def _arguments(call) -> type[BaseModel]:
    kinds = typing.get_type_hints(call)
    fields = {name: (kinds.get(name, typing.Any), ... if given.default is inspect.Parameter.empty else given.default) for name, given in inspect.signature(call).parameters.items()}
    return create_model(f"{call.__name__}Arguments", __config__=ConfigDict(protected_namespaces=()), **fields)


class Refused(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code, self.message = code, message


class MCPServer:
    def __init__(self, name: str, title: str = "", version: str = "", instructions: str = ""):
        self.name, self.title, self.version, self.instructions = name, title, version, instructions
        self.tools: dict = {}
        self.prompts: dict = {}
        self.ready = lambda: ""

    def tool(self, annotations: dict | None = None, structured_output: bool = True):
        def keep(call):
            self.tools[call.__name__] = (call, _arguments(call), annotations or {})
            return call

        return keep

    def prompt(self):
        def keep(call):
            self.prompts[call.__name__] = (call, _arguments(call))
            return call

        return keep

    def _tools(self) -> list[dict]:
        return [
            {"name": name, "description": inspect.cleandoc(call.__doc__ or ""), "inputSchema": shape.model_json_schema(), "outputSchema": {"type": "object", "additionalProperties": True}, "annotations": hints}
            for name, (call, shape, hints) in self.tools.items()
        ]

    def _prompts(self) -> list[dict]:
        return [
            {"name": name, "description": inspect.cleandoc(call.__doc__ or ""), "arguments": [{"name": field, "required": info.is_required()} for field, info in shape.model_fields.items()]}
            for name, (call, shape) in self.prompts.items()
        ]

    def _call(self, params: dict) -> dict:
        found = self.tools.get(params.get("name"))
        if found is None:
            raise Refused(-32602, f"There is no formwav tool named {params.get('name')}; call tools/list.")
        call, shape, _hints = found
        try:
            given = shape.model_validate(params.get("arguments") or {})
            closed = self.ready()
            if closed:
                raise ToolError(closed)
            result = asyncio.run(call(**{name: getattr(given, name) for name in shape.model_fields}))
        except ValidationError as wrong:
            text = "; ".join(f"{'.'.join(str(step) for step in one['loc'])}: {one['msg']}" for one in wrong.errors())
            return {"content": [{"type": "text", "text": text}], "isError": True}
        except Exception as failed:
            return {"content": [{"type": "text", "text": str(failed) or type(failed).__name__}], "isError": True}
        return {"content": [{"type": "text", "text": json.dumps(result, indent=2, ensure_ascii=False)}], "structuredContent": result, "isError": False}

    def _prompt(self, params: dict) -> dict:
        found = self.prompts.get(params.get("name"))
        if found is None:
            raise Refused(-32602, f"There is no formwav prompt named {params.get('name')}; call prompts/list.")
        call, shape = found
        try:
            given = shape.model_validate(params.get("arguments") or {})
        except ValidationError as wrong:
            raise Refused(-32602, str(wrong)) from wrong
        text = call(**{name: getattr(given, name) for name in shape.model_fields})
        return {"description": inspect.cleandoc(call.__doc__ or ""), "messages": [{"role": "user", "content": {"type": "text", "text": text}}]}

    def _answer(self, method: str, params: dict) -> dict:
        if method == "initialize":
            asked = params.get("protocolVersion")
            return {
                "protocolVersion": asked if asked in PROTOCOLS else PROTOCOLS[0],
                "capabilities": {"tools": {"listChanged": False}, "prompts": {"listChanged": False}},
                "serverInfo": {"name": self.name, "title": self.title, "version": self.version},
                "instructions": self.instructions,
            }
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": self._tools()}
        if method == "tools/call":
            return self._call(params)
        if method == "prompts/list":
            return {"prompts": self._prompts()}
        if method == "prompts/get":
            return self._prompt(params)
        raise Refused(-32601, f"no method {method}")

    def reply(self, line: str) -> dict | None:
        try:
            message = json.loads(line)
        except ValueError:
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "not JSON"}}
        if not isinstance(message, dict):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "batches are not taken; send one request at a time"}}
        number, method = message.get("id"), message.get("method")
        if number is None or method is None:
            return None
        try:
            return {"jsonrpc": "2.0", "id": number, "result": self._answer(method, message.get("params") or {})}
        except Refused as refused:
            return {"jsonrpc": "2.0", "id": number, "error": {"code": refused.code, "message": refused.message}}

    def run(self, transport: str = "stdio", **_options) -> None:
        if transport != "stdio":
            raise SystemExit("formwav's MCP server needs its own environment for HTTP: backend/formwav_mcp/serve --http")
        for stream in (sys.stdin, sys.stdout):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8")
        protocol, sys.stdout = sys.stdout, sys.stderr
        for line in sys.stdin:
            answer = self.reply(line) if line.strip() else None
            if answer:
                protocol.write(json.dumps(answer) + "\n")
                protocol.flush()


def running(address: str) -> bool:
    try:
        with urllib.request.urlopen(address + "/api/health", timeout=LOOK_LIMIT) as answer:
            return answer.status == 200
    except urllib.error.HTTPError as refused:
        return refused.code in (401, 403)
    except (OSError, ValueError):
        return False


def main() -> int:
    from app.core import startup
    from app.services import mcp_stdio

    from . import server

    tried: list[Path] = []

    def look() -> bool:
        address = os.environ.get("FORMWAV_ENGINE", "").rstrip("/") or mcp_stdio.url().rsplit("/mcp", 1)[0]
        if not running(address):
            return False
        server.ENGINE = address
        return True

    def ready() -> str:
        if look():
            return ""
        app = startup.app_beside(Path(sys.executable)) if getattr(sys, "frozen", False) and not tried and os.environ.get("FORMAI_MCP_NO_OPEN") != "1" else None
        if app is not None:
            tried.append(app)
            if startup.open_app(app):
                print("formwav: opening the app, a tool needs it", file=sys.stderr, flush=True)
                limit = time.monotonic() + OPEN_LIMIT
                while time.monotonic() < limit:
                    if look():
                        return ""
                    time.sleep(0.5)
        return "FormWav is not open, and this tool needs it. Open FormWav, then try again."

    server.mcp.ready = ready
    server.mcp.run(transport="stdio")
    return 0
