# Session Engine

The session engine is the headless state of the window: the session document, the pure reducer that changes it, the undo history and the catalogue that describes every command to agents. It lives in `frontend/src/engine/` and has no DOM. Interface modules dispatch commands and subscribe to events; they never change the document themselves. The same reducer runs outside the window in the headless runner, so a saved session edited with no window gets exactly the edits the window would make.

## Layout

| Path | What lives there |
|---|---|
| `frontend/src/engine/index.ts` | `Engine`: state with granular events (`link`, `transport`, `document`, `history`, `selection`, `view`), `dispatch`, `dispatchMerged`, `dispatchQuiet`, `undo`, `redo`, `loadDocument`, shared-editing hooks |
| `frontend/src/engine/document.ts` | `SessionDoc`, `MediaRef`, `Track`, `Clip`, the `Command` union (130 command types) and `applyCommand` |
| `frontend/src/engine/history.ts` | `History<T>`: snapshot undo and redo, 200 steps (`HISTORY_LIMIT`) |
| `frontend/src/engine/describe.ts` | Each command in a few plain words for the History tab |
| `frontend/src/engine/catalogue.ts` | `COMMAND_PARAMS`: every command type's parameters, typed against the union so a new type does not build until it is listed |
| `frontend/src/engine/editing.ts` | Editing commands as pure functions of the session (duplicate, strip silence, fades, memory locations) |
| `frontend/src/engine/timebase.ts`, `grid.ts`, `tempo.ts` | Timebases and frame rates, grid and snapping, tempo, meter and key changes |
| `frontend/src/engine/processors.ts` | The studio processor table, which must equal the core's |
| `frontend/src/engine/midi.ts`, `smf.ts`, `score.ts`, `instruments.ts`, `lyrics.ts`, `pronounce.ts` | Note clips, Standard MIDI Files, the score, instruments, sung lyrics |
| `frontend/src/engine/inspect.ts` | A summary of a session for agents and the headless runner |
| `backend/app/headless.py`, `backend/app/headless.mjs` | The headless runner: loads `document.ts`, `describe.ts`, `catalogue.ts` and `inspect.ts` through Vite in Node |

## How it works

`Engine.dispatch(command)` calls `applyCommand(current, command, newId)`. The reducer returns the same object when the command changes nothing, and the engine then records nothing. Otherwise it records the previous document in `History`, adds a History tab entry with the author (`you`, or the in-app agent while it runs), clears redo, and emits `document` and `history`. `followClips` keeps clip references consistent after the change.

Three variants exist for special cases. `dispatchMerged(command, key)` folds a stream of the same gesture (a MIDI controller moving a fader) into one undo step while the key repeats within 1.5 s. `dispatchQuiet` applies a derived change (a note clip's bounce rendered again) without an undo step. When a session is shared, `setShareHooks` routes dispatch, undo and redo to the share instead, and `applyShared` applies a numbered command with ids seeded by its op id, so every editor creates the same ids (see [[Devices-and-Sharing]]).

`loadDocument` replaces the session, clears the history and restores the saved view and selection. Positions and lengths are in samples at the session's rate, levels in dB, pans from -1 to 1 and ticks at 960 per quarter note. A clip's `sourceIn` counts the media's samples and its `length` the session's; they differ whenever a file's rate differs from the session's.

## The contract

1. Every change to the session is a command in the `Command` union, applied by `applyCommand`. The reducer stays pure: no fetch, no DOM, no clock.
2. A new command type is listed in `COMMAND_PARAMS` (the build fails otherwise), described in `describe.ts`, and dispatched by some interface code, or it is dead.
3. A command that refers to something absent returns the document unchanged rather than throwing, so a refused agent call leaves no undo step.
4. New ids come only from the `newId` argument, never from `Math.random` inside the reducer, because shared editing seeds them.
5. A live effect kind or studio processor added here must also be added to the core and the export table · see [[Audio-Core]].

## Gotchas

- History is snapshots, not inverse commands. Large documents are cheap because unchanged parts are shared by reference; copying the whole document in a command defeats that.
- `/api/generate` takes `freq`, not `hz`.
- The headless runner needs the interface's `node_modules`, because it loads the TypeScript through Vite.

## Related

[[Architecture]] · [[Interface]] · [[Agents-and-MCP]] · [[Devices-and-Sharing]]
