import type { Engine } from "../engine";
import { LIVE_PLUGIN, type Instrument, type Track } from "../engine/document";
import { INSTRUMENT_NAMES, type InstrumentKind } from "../engine/instruments";
import { renderNotes } from "../audio/notes";
import { setText } from "../vendor/nodemode/dom-stable";

/**
 * Issue #48: the browser's plug-in libraries. The Effects tab gains the installed plug-in effects (CLAP, VST3, LV2 and
 * AU, one row each, by format), added live to the selected clip's track like the built-in effects; the new Instruments
 * tab lists the built-in instruments and the installed plug-in instruments, each set on the selected note track (the
 * selected clip's track, else the first note track, else a new track) with its note clips played again. Rows use the
 * Effects tab's own classes, so the browser's search filters them as it filters the effects.
 */

type Listed = { format: string; path: string; name: string; instrument?: boolean; error?: string };

const FORMAT_ORDER = ["clap", "vst3", "lv2", "au"];
const FORMAT_LABEL: Record<string, string> = { clap: "CLAP", vst3: "VST3", lv2: "LV2", au: "Audio Unit" };
const BUILT_IN: InstrumentKind[] = ["subtractive", "fm", "wavetable", "drums"];

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const groups = (rows: Listed[], data: string, verb: string) =>
  FORMAT_ORDER.filter((f) => rows.some((r) => r.format === f))
    .map(
      (f) =>
        `<div class="fw-fxlib-group" role="group" aria-label="${FORMAT_LABEL[f]} plug-ins" data-fx-label="${FORMAT_LABEL[f]} plug-ins"><span class="fw-fxlib-label">${FORMAT_LABEL[f]}</span>${rows
          .filter((r) => r.format === f)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => `<button type="button" class="fw-fxlib-item" ${data}="plugin:${escape(r.format)}:${escape(r.path)}" data-plug-name="${escape(r.name)}" title="${verb}"><span translate="no">${escape(r.name)}</span><span class="fw-fxlib-sub">${FORMAT_LABEL[f]}</span></button>`)
          .join("")}</div>`,
    )
    .join("");

export function mountBrowserLibrary(host: HTMLElement, engine: Engine): void {
  const effects = host.querySelector<HTMLElement>('.fw-pane-media [data-panel="effects"]');
  const instruments = host.querySelector<HTMLElement>('.fw-pane-media [data-panel="instruments"]');
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  if (!effects || !instruments) return;

  const plugFx = document.createElement("section");
  plugFx.className = "fw-fxlib";
  plugFx.setAttribute("aria-label", "Plug-in effects");
  plugFx.innerHTML = `<div class="fw-fxlib-head"><span>Plug-in effects</span><span class="fw-fxlib-hint">Installed on this computer, live on the track</span></div><div data-lib="fx"><p class="fw-fxlib-more">Looking for plug-ins…</p></div>`;
  effects.append(plugFx);

  const lib = document.createElement("section");
  lib.className = "fw-fxlib";
  lib.setAttribute("aria-label", "Instruments");
  lib.innerHTML =
    `<div class="fw-fxlib-head"><span>Built in</span><span class="fw-fxlib-hint">Sets the selected note track's instrument</span></div>` +
    `<div class="fw-fxlib-group" role="group" aria-label="Built-in instruments" data-fx-label="Built-in instruments"><span class="fw-fxlib-label">formwav</span>${BUILT_IN.map((k) => `<button type="button" class="fw-fxlib-item" data-inst="${k}" title="Play the note track through the ${INSTRUMENT_NAMES[k]}"><span>${INSTRUMENT_NAMES[k]}</span><span class="fw-fxlib-sub">Built in</span></button>`).join("")}</div>` +
    `<div class="fw-fxlib-head"><span>Plug-in instruments</span><span class="fw-fxlib-hint">Installed on this computer</span></div><div data-lib="inst"><p class="fw-fxlib-more">Looking for plug-ins…</p></div>`;
  instruments.append(lib);

  const fxBox = plugFx.querySelector<HTMLElement>('[data-lib="fx"]') as HTMLElement;
  const instBox = lib.querySelector<HTMLElement>('[data-lib="inst"]') as HTMLElement;
  void fetch("/api/plugins")
    .then((r) => (r.ok ? r.json() : { plugins: [] }))
    .then((got: { plugins?: Listed[] }) => {
      const ok = (got.plugins ?? []).filter((p) => !p.error && LIVE_PLUGIN.test(`plugin:${p.format}:`));
      const fx = ok.filter((p) => !p.instrument);
      const inst = ok.filter((p) => p.instrument);
      fxBox.innerHTML = fx.length ? groups(fx, "data-plugfx", "Add this plug-in to the selected clip's track, live") : `<p class="fw-fxlib-more">No plug-in effects found. Settings, Plug-in folders adds a folder to look in.</p>`;
      instBox.innerHTML = inst.length ? groups(inst, "data-pluginst", "Play the note track through this plug-in") : `<p class="fw-fxlib-more">No plug-in instruments found. Settings, Plug-in folders adds a folder to look in.</p>`;
    })
    .catch(() => {
      setText(fxBox.querySelector("p"), "The engine did not answer: the plug-ins are listed once it does");
      setText(instBox.querySelector("p"), "The engine did not answer: the plug-ins are listed once it does");
    });

  let selected: string[] = [];
  host.addEventListener("fw-selection", (e) => {
    selected = (e as CustomEvent<string[]>).detail ?? [];
  });
  const isNoteTrack = (t: Track) => !!t.instrument || !!t.midiFx?.length || t.clips.some((c) => c.notes !== undefined);
  const selectedTrack = () => engine.get("document").tracks.find((t) => t.clips.some((c) => selected.includes(c.id)));

  plugFx.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-plugfx]");
    const name = b?.dataset.plugfx;
    if (!b || !name) return;
    const doc = engine.get("document");
    const track = selectedTrack() ?? doc.tracks[0];
    if (!track) {
      setText(notice, "Add a track first, then pick the plug-in for it");
      return;
    }
    engine.dispatch({ type: "set-track-fx", trackId: track.id, fx: [...(track.fx ?? []), { kind: "plugin", name, label: b.dataset.plugName ?? name }] });
    setText(notice, `Added to ${track.name}: ${b.dataset.plugName ?? name}`);
    if (host.querySelector<HTMLElement>(".fw-chain")?.hidden) host.querySelector<HTMLButtonElement>(".fw-tool-tray [data-chain]")?.click();
  });

  lib.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-inst], [data-pluginst]");
    if (!b) return;
    const instrument: Instrument = b.dataset.inst ? { kind: b.dataset.inst as InstrumentKind, values: {} } : { kind: "plugin", id: b.dataset.pluginst ?? "", name: b.dataset.plugName ?? "" };
    let doc = engine.get("document");
    let track = (() => {
      const picked = selectedTrack();
      return picked && isNoteTrack(picked) ? picked : (doc.tracks.find(isNoteTrack) ?? picked);
    })();
    if (!track) {
      engine.dispatch({ type: "add-track", name: b.dataset.plugName ?? INSTRUMENT_NAMES[instrument.kind as InstrumentKind] ?? "Instrument" });
      doc = engine.get("document");
      track = doc.tracks.at(-1);
    }
    if (!track) return;
    const trackId = track.id;
    engine.dispatch({ type: "set-track-instrument", trackId, instrument });
    const label = b.dataset.plugName ?? INSTRUMENT_NAMES[instrument.kind as InstrumentKind] ?? "";
    setText(notice, `Instrument for ${track.name}: ${label}`);
    const clips = (engine.get("document").tracks.find((t) => t.id === trackId)?.clips ?? []).filter((c) => c.notes?.length);
    void (async () => {
      for (const c of clips) await renderNotes(engine, trackId, c.id, c.notes ?? []).catch(() => undefined);
    })();
  });
}
