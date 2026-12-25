# Devices and Sharing

Two features reach FormWav from another device, and both are off until the person turns them on in the window. Paired devices on the local network open the recording room and record on their own microphone. A guest link through the person's own cloudflared tunnel admits the same pairing and recording room from anywhere. Shared editing, several editors changing one open session with the engine ordering their commands, is not in the window at present: a paired device reaches the recording room only, so nobody could join. Everything else (sessions, effects, code, providers, models) stays the desktop window's.

## Layout

| Path | What lives there |
|---|---|
| `backend/app/routers/remote.py` | Pairing and the network listener: off by default, port 8978 (`FORMWAV_REMOTE_PORT`), six-digit codes, device tokens in an HttpOnly SameSite=Strict cookie, `DEVICE_PATHS` and `GUEST_PATHS` |
| `backend/app/routers/room.py` | The recording room: a track per guest, takes timed against the engine's clock, the `/room` page |
| `backend/app/routers/share.py` | Shared editing: the document when sharing began and every command since, numbered in arrival order |
| `backend/app/services/tunnel.py` | The guest link through the person's cloudflared |
| `backend/app/core/window_key.py` | Requests from the device listener reach `remote.DEVICE_PATHS` and nothing else |
| `frontend/src/ui/room.ts`, `frontend/src/ui/share.ts` | The window's side of the room, and of shared editing (kept, not mounted) |
| `frontend/src/engine/index.ts` | `setShareHooks` and `applyShared` |
| `backend/tests/test_remote.py`, `test_room.py`, `test_device_reach.py` | Tests for pairing, the room and what a device can reach |

## How it works

**Pairing.** Turned on in Settings > Devices, a second listener opens on every network interface at the fixed port; the first listener stays on 127.0.0.1 and is unchanged. The desktop shows a six-digit code that lasts five minutes and works once. A phone or browser enters it at `http://<address>:<port>/pair` and receives a device token in an HttpOnly cookie; only a hash of each token is stored. Five wrong codes cancel every live code. The phone pairing looks up this computer's address only while the listener is on, and never through Bonjour.

**Recording room.** Paired devices join a room. The desktop starts and stops a take; each guest records its own microphone (lossless, the browser's processing off) and sends the take when the desktop stops. Every answer carries the engine's clock, so a guest knows within its local round trip when its first sample was taken, and the desktop places each take on its own track at that offset. The room is in memory and lasts as long as the engine runs.

**Shared editing (not in the window at present).** formwav's edits are commands applied by one pure reducer, so editors that apply the same commands in the same order hold the same session. The engine keeps the document from when sharing began and numbers every command as it arrives; a late joiner takes that document and replays the commands. Each command carries an op id that seeds the ids it creates, so every editor makes the same ones. While shared, each editor's undo is its own. Media needs no copying, because every editor works through this engine. Saving stays the desktop's.

## The contract

1. The device listener admits `GUEST_PATHS` (pairing, the room page, its status and the upload of a take) and nothing else. Never widen that set.
2. The guest link opens its listener on 127.0.0.1 only, for the person's cloudflared to tunnel to.
3. Only the desktop window can turn the listener on, show codes or remove devices.
4. Room and share state is in memory; nothing about them is written to the session file.

## Gotchas

- Browsers open a microphone only in a secure context, which a plain address on the local network is not; the guest link's HTTPS address is one. `cloudflared` is installed by the person and is not bundled or downloaded by formwav.
- A device that paired cannot open a session, run an effect or reach an agent route: that is by design, not a bug.

## Related

[[Engine-Service]] · [[Session-Engine]] · [[Architecture]]
