# Extensions

FormWav loads extensions made to the Form Extension Contract, API 1, with product id `formwav`. An extension is a folder with a `manifest.json` and web files. FormWav runs its pages in a sandboxed frame and talks to them over `postMessage` (JSON-RPC 2.0, `"formext": 1`). An extension reads and changes the session only through formwav's own commands, and everything one call changes is one undo step. The full host reference is `docs/EXTENSIONS.md`; this page is the map for changing the host.

## Layout

| Path | What lives there |
|---|---|
| `docs/EXTENSIONS.md` | What formwav answers: `host.hello`, `document.read`, `document.apply`, `app.commands`, `app.run`, events, files, network, storage, where extensions appear |
| `backend/app/services/formext_host.py` | The family kit's host: manifest checks (id, version, permissions), reading FormPortal's enabled.json and dev.json, file types |
| `backend/app/formportal_paths.py` | FormPortal's folder: `FORMPORTAL_ROOT`, else the per-system default |
| `backend/app/routers/extensions.py` | `GET /api/extensions`, `GET /api/extensions/stamp`, files at `/api/extensions/files/{id}/{version}/{path}` with a strict Content-Security-Policy |
| `frontend/src/ui/extensions.ts` | The Extensions menu and panel, the sandboxed frames, the permission prompt, the JSON-RPC handlers |
| `frontend/src/extensions/registry.ts` | The window's internal module registry (`activateAll`), separate from contract extensions |
| `frontend/src/styles/extensions.css` | The panel's styles, tokens only |

## How it works

FormPortal installs a `.formpkg` and lists it in extensions/formwav/enabled.json inside FormPortal's folder; form.ext's Run in App lists a development folder in extensions/formwav/dev.json there. The engine reads both and serves each extension's files from its own origin under `/api/extensions/files/`. The window polls the change stamp every 2 s while it has focus (and on Reload extensions) and updates only the rows and panels that changed.

The first time a version of an extension opens a panel or runs a command, the window lists its permissions in plain words with Allow and Not now, before the page loads. Allow is kept for that id, version and permission set. `document.apply` takes the reducer's own commands (`{ "command": "<type>", "args": {...} }`) and applies all of one call as one undo step, or none if the session refuses one. `app.run` runs a registry command by id. Agents reach extensions through `formwav_extensions_list` and `formwav_extension_command`, or `./formwav cli extensions`.

## The contract

1. An extension never gets a second path into the session: it uses reducer commands or registry commands, and each call is one undo step.
2. The host stays at contract API 1 (`API = "1"` in `formext_host.py`; `host_api` in `agents/manifest.json`). A new method is added to `docs/EXTENSIONS.md` in the same change.
3. Extension pages are served with the strict policy and `nosniff`; `net.fetch` is `https://` only and never reaches this computer or the local network.
4. `formext_host.py` is the extension kit's file and `formportal_paths.py` is FormVFX's (`backend/HASHOUT_LOG.md`); keep them in step with those copies rather than forking them here.

## Gotchas

- `minimum_app` is compared with `backend/app/core/version.py`; a checkout between releases reports the last release.
- A command with no panel runs in a hidden frame that closes on `ext.done` or after 120 s with no request waiting.

## Related

[[Interface]] · [[Agents-and-MCP]] · [[Engine-Service]]
