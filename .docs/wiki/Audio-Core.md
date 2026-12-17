# Audio Core

The audio core is one Rust crate, `native/formwav-dsp`, built three ways: to `wasm32-unknown-unknown` for the window's player, as the Python module `formwav_dsp` (pyo3, through maturin) for the engine's exports and native output, and natively with cpal for audio devices and MIDI. Because the same code mixes the preview and the export, what plays is what exports. Its sibling crate `native/formwav-studio` holds formwav's own studio processors, which the core runs as one stage kind, `processor`.

## Layout

| Path | What lives there |
|---|---|
| `native/formwav-dsp/Cargo.toml` | Features: `python` (pyo3), `native` (cpal with PulseAudio, midir, CLAP loading), `asio` (opt-in, needs Steinberg's SDK, not in the default build); a version site |
| `native/formwav-dsp/pyproject.toml` | The maturin build of the Python module, with the `python` feature |
| `native/formwav-dsp/src/render.rs` | `Player`: sources, clips, fades (`fade_curve`), position, render to a stereo pair; note sources |
| `native/formwav-dsp/src/fx.rs` | The nineteen live stages and the processor stage; racks of parallel chains |
| `native/formwav-dsp/src/graph.rs`, `pan.rs`, `layout.rs` | Node and port model and processing order, panning, surround layouts |
| `native/formwav-dsp/src/loudness.rs` | BS.1770-4 integrated loudness and the 4x oversampled true peak |
| `native/formwav-dsp/src/synth.rs`, `instruments.rs`, `wavetable.rs`, `multisample.rs` | The built-in synths, FM and wavetable, the multi-zone sampler |
| `native/formwav-dsp/src/wav.rs`, `peaks.rs`, `onsets.rs` | WAV probe and decode, the peak pyramid for waveforms, transient detection |
| `native/formwav-dsp/src/wasm.rs` | The C ABI the window calls (`fw_alloc`, `fw_player_new` and the rest) |
| `native/formwav-dsp/src/python.rs` | The Python module: `render`, `probe`, `loudness`, `true_peak`, `processors`, the `NativeOutput`, `NativeInput`, `MidiInput` and `MidiOutput` classes |
| `native/formwav-dsp/src/native.rs`, `midi.rs` | Native output and capture through cpal, MIDI in and out (feature `native`) |
| `native/formwav-dsp/src/plugin.rs`, `helper.rs` | Hosted plug-ins in the native build: an in-process CLAP insert, or a helper process per insert · see [[Plugin-Hosting]] |
| `native/formwav-dsp/tests/` | `stages.rs`, `processors.rs`, `mixer.rs`, `buses.rs`, `fades.rs`, `bounce.rs`, `master.rs`, `instruments.rs` |
| `native/formwav-studio/src/` | 24 stereo block processors: `eq.rs`, `strip.rs`, `dynamics.rs`, `space.rs`, `modulation.rs`, `color.rs`, `pitch.rs`, `utility.rs`, with `filters.rs`, `delay.rs` and `rng.rs` |
| `frontend/src/audio/player.ts`, `player-worklet.ts` | The window's side: loads `/core/formwav_dsp.wasm` into an AudioWorklet |
| `backend/app/services/render.py` | The engine's side: `plan()` turns a session into the core's stages and buses, `render()` mixes it |

## How it works

In the window, `frontend/oc_install` (and CI) builds the crate for `wasm32-unknown-unknown` and copies the result to frontend/public/core/formwav_dsp.wasm (a build output, not in git). `player.ts` fetches it and the AudioWorklet in `player-worklet.ts` instantiates it, feeding the core a plan built from the session document. Edits change the plan while playback continues.

In the engine, `backend/oc_install` runs `maturin develop` so `import formwav_dsp` works in the engine's venv. An export posts the session to `/api/render`; `backend/app/services/render.py` builds the same plan (stages, buses, sends, VCAs, automation, sidechains, racks) and calls the core's `render`. The engine also opens native output with `NativeOutput.open(device, rate)`, which plays the mix through cpal and can run note sources and live instruments. On Linux the native build opens the sound server's output (PulseAudio or PipeWire) rather than relying on the ALSA configuration.

Hosted plug-ins play only in the native build: in native output and in exports. The browser's WebAssembly passes a `plugin` stage by.

## The contract

1. A change to the mixing math is made once, in the core, and reaches preview and export together. No second mixer in TypeScript or Python.
2. A new live effect kind is added to the core's stage list, the document's kinds and their normalising, the player's two maps and automation list, the lanes' filter lists, the export table in `backend/app/services/render.py`, the inspector and the editor tabs. TypeScript catches some of these, not all.
3. The studio processor table in `frontend/src/engine/processors.ts` must equal the core's; `backend/tests/test_processors.py` checks it.
4. The core's version is a release version site (`Cargo.toml` and `Cargo.lock`).
5. The default build stays free of the ASIO SDK, so it stays Apache-2.0.

## Gotchas

- The interface tests need the built core at frontend/public/core/formwav_dsp.wasm; without it the page's core answers 404 and the tests that play fail.
- The wasm build is stripped of debug info by `CARGO_PROFILE_RELEASE_STRIP=debuginfo` in `frontend/oc_install` and CI only; the release profile does not strip, because a misaligned native library from a newer strip was refused by macOS's loader.
- A plug-in stage is silent in the window's preview by design. Native output plays it.

## Related

[[Architecture]] · [[Plugin-Hosting]] · [[Session-Engine]] · [[Engine-Service]]
