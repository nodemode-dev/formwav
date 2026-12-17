# Interface

The interface is the window: vanilla TypeScript and Vite, with no framework. It mounts its shell once and patches the DOM in place as the engine's events arrive, so nothing flashes or shifts. It owns the session (through [[Session-Engine]]), plays it through the WebAssembly core, and calls the engine service for everything else. The same build runs in a browser from source, in the desktop shell and in the Android WebView; `frontend/src/ui/platform.ts` and `frontend/src/ui/desktop.ts` adapt it to where it runs.

## Layout

| Path | What lives there |
|---|---|
| `frontend/index.html`, `frontend/src/main.ts` | Critical inline style and theme boot; the entry that loads fonts, styles, the engine, extensions and the shell |
| `frontend/vite.config.ts` | Dev server on 3060 (and 3061) on loopback, strict port, `/api` proxied to 127.0.0.1:8060 |
| `frontend/src/ui/shell.ts` | The header, browser, arrangement, editor and footer, mounted once |
| `frontend/src/ui/commands.ts` | The command registry: every menu item and session tool, with id, label, group, keys, params and `mutates`, `risky`, `windowOnly` flags; the command palette |
| `frontend/src/ui/lanes.ts`, `ruler.ts`, `toolbar.ts`, `transport.ts`, `editing.ts` | Track lanes and clips, the ruler, the toolbar, transport, the Edit, Track and Clip menus |
| `frontend/src/ui/mixer.ts`, `meter.ts`, `strips.ts`, `inspector-pane.ts`, `editor-tabs.ts` | The mixer, meters, the inspector and the editor's Effects, Devices, Synth and Pads tabs |
| `frontend/src/ui/piano-roll.ts`, `step-sequencer.ts`, `launcher.ts`, `score.ts`, `sampler-zones.ts` | Note clips, patterns, the session view, the score, the sampler |
| `frontend/src/ui/spectrogram-view.ts`, `draw-tool.ts`, `essential-sound.ts`, `normalize.ts` | Spectral view and selection, the draw tool, Clip sound presets, loudness |
| `frontend/src/ui/record.ts`, `inputs.ts`, `midi-*.ts`, `output-select.ts` | Recording, inputs, MIDI ports, learn and settings, the native output picker |
| `frontend/src/ui/projects.ts`, `autosave.ts`, `file-menu.ts`, `import.ts`, `export.ts`, `cloud.ts` | Sessions, autosave, import and export, Google Drive and Dropbox |
| `frontend/src/ui/prefs.ts`, `prefs-models.ts`, `models-pane.ts`, `prefs-about.ts` | Preferences, including Keys and Models and Models on this computer |
| `frontend/src/ui/i18n.ts`, `frontend/src/i18n/` | Translation in place from English: 25 tables (`<code>.json`) plus per-feature additions under `frontend/src/i18n/added/` |
| `frontend/src/ui/themes.ts`, `theme-menu.ts`, `ui-scale.ts`, `frontend/src/styles/` | Themes, accents, interface size; `frontend/src/styles/tokens.css` holds every colour and size |
| `frontend/src/ui/desktop.ts`, `native-menu.ts`, `platform.ts` | Calls to the desktop shell, the macOS menu bar, Android and Termux |
| `frontend/src/audio/` | `player.ts` and `player-worklet.ts` (the core in an AudioWorklet), `recorder.ts`, `notes.ts`, `surround.ts`, `native-node.ts` |
| `frontend/src/io/` | Engine clients: health, media, projects, render, presets, device groups, the window key |
| `frontend/tests/window/test_window.py` | The window smoke test (Playwright), run by the `window smoke (F7)` CI job |

## How it works

`main.ts` loads the styles, creates the engine and mounts the shell. `frontend/src/io/window-key.ts` gets the window key: the one the desktop shell or Android app placed in `window.__FORMWAV_WINDOW_KEY` (read once and deleted), or one kept for this tab, or a fresh claim of `/api/window/key`; every engine call then carries it in `X-Formwav-Window-Key`. Each panel subscribes to the engine events it needs and patches only what changed; lists are keyed so rows are reused. Menus are built from the command registry, so the palette, the menu bar, keyboard shortcuts, the in-app agent and outside agents all run the same commands. A new menu item becomes a command by itself; give it clear words and a title.

`frontend/src/ui/i18n.ts` translates text nodes and attributes by exact English match. Code writes English; each other language has a table keyed by the English, with numbers as `{0}` and names as `{a}`. User content is marked `translate="no"`.

On macOS in the desktop app the menus are the system menu bar's (`native-menu.ts` sends their labels, ids and shortcuts to the shell's `set_menu`). On Linux and Windows the window draws its own titlebar and menus; on Linux the person can switch to the desktop's titlebar. On Android the page reads `window.__FORM_PLATFORM__` and picks the desktop, touch or one-column layout.

## The contract

1. Stable mounted DOM: patch in place, no flash, no layout shift.
2. Every colour and size comes from a token in `frontend/src/styles/tokens.css`. Icons are inline `currentColor` SVG; no emoji, and no sparkle icon for AI anywhere (agents use the robot, chat the speech bubble, terminals the prompt from `frontend/src/ui/icons-agent.ts`).
3. Panels dispatch commands; they never change the document directly.
4. A new interface string needs an entry in all 25 tables. Never find an element by its visible words or `aria-label` in code.
5. The page calls only the shell commands listed in `src-tauri/capabilities/default.json`; never add to that list.

## Gotchas

- `npm run build` type-checks first (`tsc --noEmit && vite build`); the dev server does not, so a type error shows only in the build.
- A canvas drawn before its panel has a width draws at a floor scale; wait for the ResizeObserver frame before measuring.
- No other product competing with formwav is named in interface strings, code or docs; describe a feature by what it does.

## Related

[[Session-Engine]] · [[Audio-Core]] · [[Desktop-Shell]] · [[Extensions]]
