import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app.routers import claude
from app.services import mcp_stdio


class Slow(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        time.sleep(1.5)
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "result": {}}).encode()
        try:
            self.send_response(200)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass

    def log_message(self, *args):
        pass


def test_the_stdio_relay_waits_longer_than_the_engine_can_hold_a_call():
    assert mcp_stdio.WAIT > claude.Consent.LIMIT + claude.Bridge.WAIT


def test_a_call_still_running_is_not_reported_as_formwav_being_closed(monkeypatch):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Slow)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        monkeypatch.setattr(mcp_stdio, "WAIT", 0.3)
        line = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "x", "arguments": {}}})
        out = json.loads(mcp_stdio.relay(line, f"http://127.0.0.1:{server.server_address[1]}/mcp"))
        assert out["id"] == 7 and out["error"]["code"] == -32001
        assert "may still be working" in out["error"]["message"] and "open the formwav app" not in out["error"]["message"]
        monkeypatch.setattr(mcp_stdio, "WAIT", 10.0)
        assert json.loads(mcp_stdio.relay(line, f"http://127.0.0.1:{server.server_address[1]}/mcp")) == {"jsonrpc": "2.0", "id": 7, "result": {}}
    finally:
        server.shutdown()
        server.server_close()
