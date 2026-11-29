"""What a device paired on the local network reaches: pairing and capturing a recording on that device (the recording
room's page, its status and the upload of a take). Every other route group stays the desktop window's."""

import io
import wave

import pytest
from fastapi.testclient import TestClient

from app.core import window_key
from app.main import app
from app.routers import remote, room
from app.services import models_disk, nyquist, projects

desk = TestClient(app, base_url="http://127.0.0.1:8060", headers={"x-formwav-local": "1", window_key.HEADER: window_key.KEY})


def _phone():
    return TestClient(remote.Marked(app), base_url="http://192.168.1.20:8978", headers={"x-formwav-local": "1"})


def _tone(seconds=0.5, rate=48000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x10\x00" * int(seconds * rate))
    return buf.getvalue()


@pytest.fixture
def ran(monkeypatch):
    calls = []
    monkeypatch.setattr(models_disk, "open_folder", lambda *a, **k: calls.append("open-folder") or {})
    monkeypatch.setattr(nyquist, "run", lambda *a, **k: calls.append("nyquist") or {})
    monkeypatch.setattr(nyquist, "install_plugins", lambda *a, **k: calls.append("nyquist-install") or {})
    monkeypatch.setattr(projects, "open_file", lambda *a, **k: calls.append("open-file") or {})
    monkeypatch.setattr(projects, "save", lambda *a, **k: calls.append("save") or {})
    return calls


@pytest.fixture
def paired(tmp_path, monkeypatch):
    monkeypatch.setenv("FORMWAV_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(remote, "start", lambda app: None)
    monkeypatch.setattr(remote, "stop", lambda: None)
    remote._codes.clear()
    remote._failures["count"] = 0
    room._room.update(take=None, guests={}, arrived=[])
    desk.put("/api/remote", json={"enabled": True})
    phone = _phone()
    code = desk.post("/api/remote/code").json()["code"]
    assert phone.post("/api/remote/pair", json={"code": code, "name": "Phone"}).status_code == 200
    return phone


def _refused(reply) -> bool:
    return reply.status_code == 403 and reply.json()["detail"].startswith("refused")


def test_a_paired_device_records_and_sends_a_take(paired):
    assert paired.get("/pair").status_code == 200
    page = paired.get("/room")
    assert page.status_code == 200 and "Recording room" in page.text
    assert paired.get("/api/room", params={"status": "waiting"}).json()["me"]["guest"] is True
    take = desk.post("/api/room/start").json()["take"]
    sent = paired.post("/api/room/take", params={"take": take["id"], "started": take["started"]}, content=_tone())
    assert sent.status_code == 200 and sent.json()["media"]["frames"] == 24000


def test_a_paired_device_reaches_only_the_recording_room_page(paired):
    for path in ("/", "/index.html", "/assets/app.js"):
        reply = paired.get(path, follow_redirects=False)
        assert reply.status_code == 303 and reply.headers["location"] == "/room", path


def test_an_unpaired_device_is_still_sent_to_pairing(tmp_path, monkeypatch):
    monkeypatch.setenv("FORMWAV_DATA_DIR", str(tmp_path))
    reply = _phone().get("/", follow_redirects=False)
    assert reply.status_code == 303 and reply.headers["location"] == "/pair"
    assert _refused(_phone().get("/api/room"))


def test_a_paired_device_runs_no_nyquist_code(paired, ran):
    assert _refused(paired.post("/api/media/any/nyquist", json={"code": "(mult *track* 0)"}))
    assert _refused(paired.get("/api/nyquist/plugins"))
    assert _refused(paired.post("/api/nyquist/plugins/install"))
    assert ran == []


def test_a_paired_device_opens_and_overwrites_no_session(paired, ran):
    assert _refused(paired.post("/api/projects/open-file", json={"path": "/tmp/elsewhere.fmw"}))
    assert _refused(paired.put("/api/projects/Mine", json={"tracks": []}))
    assert _refused(paired.get("/api/projects"))
    assert _refused(paired.get("/api/projects/Mine/file"))
    assert _refused(paired.post("/api/projects/upload", content=b"x"))
    assert _refused(paired.put("/api/autosave", json={}))
    assert ran == []


def test_a_paired_device_reaches_no_providers_or_models(paired, ran):
    assert _refused(paired.get("/api/providers"))
    assert _refused(paired.post("/api/providers/local/generate", json={"prompt": "rain"}))
    assert _refused(paired.get("/api/models/disk"))
    assert _refused(paired.post("/api/models/open-folder"))
    assert _refused(paired.delete("/api/providers/local-speech/any"))
    assert ran == []


def test_a_paired_device_reaches_no_media_render_or_shared_editing(paired):
    assert _refused(paired.get("/api/media"))
    assert _refused(paired.post("/api/media", content=_tone()))
    assert _refused(paired.post("/api/render", json={}))
    assert _refused(paired.get("/api/share"))
    assert _refused(paired.get("/api/share/join"))
    assert _refused(paired.get("/api/cloud"))
    assert _refused(paired.get("/api/health"))


def test_a_paired_device_runs_no_room_control_or_agent_call(paired):
    assert _refused(paired.post("/api/room/start"))
    assert _refused(paired.post("/api/room/stop"))
    assert _refused(paired.post("/api/room/placed", json={"media": []}))
    assert _refused(paired.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
    assert _refused(paired.post("/api/media/any/nyquist", json={"code": "1"}, headers={window_key.AGENT_HEADER: "agent"}))


def test_a_window_key_through_the_network_listener_opens_nothing_more(paired):
    keyed = {window_key.HEADER: window_key.KEY}
    assert _refused(paired.get("/api/providers", headers=keyed))
    assert _refused(paired.put("/api/projects/Mine", json={"tracks": []}, headers=keyed))


def test_the_window_guard_admits_a_device_only_on_the_capture_routes():
    seen = []

    async def inner(scope, receive, send):
        seen.append(scope["path"])

    sent = []

    async def send(message):
        sent.append(message)

    async def receive():
        return {"type": "http.request"}

    import asyncio

    guard = window_key.WindowKeyGuard(inner)
    for method, path in (("POST", "/api/room/take"), ("GET", "/api/room"), ("GET", "/api/providers"), ("POST", "/api/projects/open-file")):
        asyncio.run(guard({"type": "http", "method": method, "path": path, "headers": [], "formwav.remote": True}, receive, send))
    assert seen == ["/api/room/take", "/api/room"]
    assert [m["status"] for m in sent if m["type"] == "http.response.start"] == [403, 403]


def test_the_desktop_keeps_every_route_group(paired, ran):
    assert desk.get("/api/providers").status_code == 200
    assert desk.get("/api/share").status_code == 200
    assert desk.get("/api/projects").status_code == 200
    assert desk.post("/api/projects/open-file", json={"path": "/tmp/elsewhere.fmw"}).status_code == 200
    assert ran == ["open-file"]


def _through_network(method, path, cookie):
    """A request as the network listener hands it on, the path exactly as sent (no client tidies it first)."""
    import asyncio

    messages = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http", "path": path,
        "raw_path": path.encode("latin-1"), "query_string": b"", "root_path": "", "client": ("192.168.1.20", 50000),
        "server": ("192.168.1.10", 8978), "formwav.remote": True,
        "headers": [(b"host", b"192.168.1.10:8978"), (b"cookie", f"{remote.COOKIE}={cookie}".encode()), (b"x-formwav-local", b"1"),
                    (b"origin", b"http://192.168.1.10:8978"), (b"access-control-request-method", b"POST")],
    }
    asyncio.run(app(scope, receive, send))
    start = next(m for m in messages if m["type"] == "http.response.start")
    return start["status"], dict(start.get("headers") or []).get(b"location")


def test_a_paired_device_reaches_nothing_beside_the_capture_routes(paired):
    cookie = paired.cookies[remote.COOKIE]
    assert _through_network("GET", "/api/room", cookie)[0] == 200
    near = [
        ("GET", "/api/room/"), ("get", "/api/room"), ("HEAD", "/api/room"), ("OPTIONS", "/api/room/take"),
        ("PUT", "/api/room/take"), ("GET", "/api/room/../cloud"), ("GET", "/api/room/%2e%2e/cloud"),
        ("GET", "/api/room/take"), ("POST", "/api/room"), ("HEAD", "/room"), ("POST", "/room"),
    ]
    for method, path in near:
        assert _through_network(method, path, cookie) == (403, None), (method, path)
    for path in ("/room/", "/API/room", "/api\\cloud", "//api/cloud", "/room/../index.html", "/static\\..\\index.html"):
        assert _through_network("GET", path, cookie) == (303, b"/room"), path


def test_a_paired_device_opens_no_websocket(paired):
    from starlette.websockets import WebSocketDisconnect

    origin = {"origin": "http://192.168.1.20:8978", "cookie": f"{remote.COOKIE}={paired.cookies[remote.COOKIE]}"}
    for path in ("/api/audio/native", "/api/terminal", "/api/room"):
        with pytest.raises(WebSocketDisconnect) as closed, paired.websocket_connect(path, headers=origin):
            pass
        assert closed.value.code == 4403, path



def test_the_devices_row_offers_a_microphone_in_every_language():
    from conftest import ROOT

    prefs = (ROOT / "frontend/src/ui/prefs.ts").read_text(encoding="utf-8")
    row = next(line for line in prefs.splitlines() if '"Devices on this network"' in line)
    text = row.split('"Devices on this network", "', 1)[1].split('"', 1)[0]
    assert "microphone" in text and "remote" not in text
    tables = sorted((ROOT / "frontend/src/i18n").glob("*.json"))
    assert len(tables) == 25
    import json

    for table in tables:
        merged = {}
        for added in sorted((ROOT / "frontend/src/i18n/added").glob(f"*/{table.name}")):
            merged.update(json.loads(added.read_text(encoding="utf-8")))
        assert merged.get(text), table.name
