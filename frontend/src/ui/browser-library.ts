import type { Engine } from "../engine";
import { LIVE_PLUGIN, type Instrument, type Track } from "../engine/document";
import { INSTRUMENT_NAMES, type InstrumentKind } from "../engine/instruments";
import { renderNotes } from "../audio/notes";
import { setText } from "../vendor/nodemode/dom-stable";
import { ANDROID_PLUGINS, isAndroid } from "./platform";

/**
 * Issue #48: the browser's plug-in libraries. The Effects tab gains the installed plug-in effects (CLAP, VST3, LV2 and
 * AU, one row each, by format), added live to the selected clip's track like the built-in effects; the new Instruments
 * tab lists the built-in instruments and the installed plug-in instruments, each set on the selected note track (the
 * selected clip's track, else the first note track, else a new track) with its note clips played again. Rows use the
 * Effects tab's own classes, so the browser's search filters them as it filters the effects.
 */

type Listed = { format: string; path: string; name: string; vendor?: string; instrument?: boolean; error?: string };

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
          .map((r) => `<button type="button" class="fw-fxlib-item" ${data}="plugin:${escape(r.format)}:${escape(r.path)}" data-plug-name="${escape(r.name)}" title="${verb}"><span translate="no">${escape(r.name)}</span><span class="fw-fxlib-sub" translate="no">${r.vendor ? `${escape(r.vendor)} · ` : ""}${FORMAT_LABEL[f]}</span></button>`)
          .join("")}</div>`,
    )
    .join("");

/** A plug-in file the scan could not read: its file name, the format and the reason, not clickable. */
const fileName = (r: Listed) => (r.path.split(/[\\/]/).pop() ?? r.path).replace(/#\d+$/, "").replace(/\.(clap|vst3|so|dll|dylib|component)$/i, "");
const unread = (rows: Listed[]) =>
  rows.length
    ? `<div class="fw-fxlib-group fw-fxlib-unread" role="group" aria-label="Plug-ins that could not be read" data-fx-label="Plug-ins that could not be read"><span class="fw-fxlib-label">Could not be read</span>${rows
        .map((r) => `<div class="fw-fxlib-item" translate="no" title="${escape(`${r.path}: ${r.error ?? ""}`)}"><span translate="no">${escape(r.name || fileName(r))}</span><span class="fw-fxlib-sub" translate="no">${escape(FORMAT_LABEL[r.format] ?? r.format.toUpperCase())}: ${escape(r.error ?? "")}</span></div>`)
        .join("")}</div>`
    : "";

const RESCAN = `<p class="fw-fxlib-more fw-fxlib-rescan">Installed a plug-in while formwav was open, or one is missing? <button type="button" class="fw-ibtn" data-rescan>Scan again</button></p>`;

/** The plug-ins of the other tab a search matches, by name, maker or format, for the "found in" line. */
const matching = (rows: Listed[], q: string) => rows.filter((r) => `${r.name} ${r.vendor ?? ""} ${FORMAT_LABEL[r.format] ?? ""}`.toLowerCase().includes(q));

export function mountBrowserLibrary(host: HTMLElement, engine: Engine): void {
  const effects = host.querySelector<HTMLElement>('.fw-pane-media [data-panel="effects"]');
  const instruments = host.querySelector<HTMLElement>('.fw-pane-media [data-panel="instruments"]');
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  if (!effects || !instruments) return;

  const plugFx = document.createElement("section");
  plugFx.className = "fw-fxlib";
  plugFx.setAttribute("aria-label", "Plug-in effects");
  plugFx.innerHTML = `<div class="fw-fxlib-head"><span>Plug-in effects</span><span class="fw-fxlib-hint">Installed on this computer, live on the track</span></div><div data-lib="fx"><p class="fw-fxlib-more">Looking for plug-ins…</p></div><p class="fw-fxlib-more fw-fxlib-found" data-found="inst" hidden><span>Nothing here; Instruments has:</span> <span translate="no" data-found-names></span> <button type="button" class="fw-ibtn" data-show-tab="instruments">Show Instruments</button></p>`;
  effects.append(plugFx);

  const lib = document.createElement("section");
  lib.className = "fw-fxlib";
  lib.setAttribute("aria-label", "Instruments");
  lib.innerHTML =
    `<div class="fw-fxlib-head"><span>Built in</span><span class="fw-fxlib-hint">Sets the selected note track's instrument</span></div>` +
    `<div class="fw-fxlib-group" role="group" aria-label="Built-in instruments" data-fx-label="Built-in instruments"><span class="fw-fxlib-label">formwav</span>${BUILT_IN.map((k) => `<button type="button" class="fw-fxlib-item" data-inst="${k}" title="Play the note track through the ${INSTRUMENT_NAMES[k]}"><span>${INSTRUMENT_NAMES[k]}</span><span class="fw-fxlib-sub">Built in</span></button>`).join("")}</div>` +
    `<div class="fw-fxlib-head"><span>Plug-in instruments</span><span class="fw-fxlib-hint">Installed on this computer</span></div><div data-lib="inst"><p class="fw-fxlib-more">Looking for plug-ins…</p></div>` +
    `<p class="fw-fxlib-more fw-fxlib-found" data-found="fx" hidden><span>Nothing here; Effects has:</span> <span translate="no" data-found-names></span> <button type="button" class="fw-ibtn" data-show-tab="effects">Show Effects</button></p>`;
  instruments.append(lib);

  const fxBox = plugFx.querySelector<HTMLElement>('[data-lib="fx"]') as HTMLElement;
  const instBox = lib.querySelector<HTMLElement>('[data-lib="inst"]') as HTMLElement;
  // the browser makes the search box after this mounts, so it is looked up when needed and heard through the host
  const searchBox = () => host.querySelector<HTMLInputElement>("[data-browse-search]");
  let fx: Listed[] = [];
  let inst: Listed[] = [];
  const builtIn: Listed[] = BUILT_IN.map((k) => ({ format: "", path: k, name: INSTRUMENT_NAMES[k] }));

  // a search that finds nothing in this tab says what it finds in the other one, so an instrument searched for among
  // the effects (or the other way round) is not taken for missing
  const found = () => {
    const q = (searchBox()?.value ?? "").trim().toLowerCase();
    // the line's words are fixed per tab so they translate; the plug-ins' names follow in a span kept untranslated
    const say = (line: HTMLElement | null, panel: HTMLElement, there: Listed[]) => {
      if (!line) return;
      const here = panel.querySelector(".fw-fxlib-item:not([data-search-hidden]), .fw-fx-group-row:not([data-search-hidden])");
      const elsewhere = q && !here ? matching(there, q) : [];
      const names = [...new Set(elsewhere.map((r) => r.name))];
      const text = names.length ? `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}` : "";
      setText(line.querySelector("[data-found-names]"), text);
      if (line.hidden !== !text) line.hidden = !text;
    };
    // Scan again is not a result: it steps aside while a search is shown, rather than moving with the results
    for (const line of host.querySelectorAll<HTMLElement>(".fw-fxlib-rescan")) {
      if (line.hidden !== !!q) line.hidden = !!q;
    }
    say(lib.querySelector<HTMLElement>('[data-found="fx"]'), instruments, fx);
    say(plugFx.querySelector<HTMLElement>('[data-found="inst"]'), effects, [...builtIn, ...inst]);
  };
  // a microtask, so it runs after every input listener, the browser's filter among them, has hidden what does not match
  host.addEventListener("input", (e) => {
    if ((e.target as HTMLElement).matches?.("[data-browse-search]")) queueMicrotask(found);
  });

  const load = (refresh: boolean) =>
    fetch(`/api/plugins${refresh ? "?refresh=1" : ""}`)
      .then((r) => (r.ok ? r.json() : { plugins: [] }))
      .then((got: { plugins?: Listed[] }) => {
        const listed = got.plugins ?? [];
        const ok = listed.filter((p) => !p.error && LIVE_PLUGIN.test(`plugin:${p.format}:`));
        // a plug-in file the scan could not read is listed with its reason in both tabs, since the scan cannot tell
        // whether it held instruments or effects
        const bad = listed.filter((p) => p.error && FORMAT_LABEL[p.format]);
        fx = ok.filter((p) => !p.instrument);
        inst = ok.filter((p) => p.instrument);
        if (isAndroid()) {
          fxBox.innerHTML = instBox.innerHTML = `<p class="fw-fxlib-more">${ANDROID_PLUGINS}</p>`;
          return;
        }
        fxBox.innerHTML = (fx.length ? groups(fx, "data-plugfx", "Add this plug-in to the selected clip's track, live") : `<p class="fw-fxlib-more">No plug-in effects found. Settings, Plug-in folders adds a folder to look in.</p>`) + unread(bad) + RESCAN;
        instBox.innerHTML = (inst.length ? groups(inst, "data-pluginst", "Play the note track through this plug-in") : `<p class="fw-fxlib-more">No plug-in instruments found. Settings, Plug-in folders adds a folder to look in.</p>`) + unread(bad) + RESCAN;
        // rows that arrive after a search was typed are filtered as the rows already there were
        const search = searchBox();
        if (search?.value.trim()) search.dispatchEvent(new Event("input", { bubbles: true }));
      });

  void load(false).catch(() => {
    setText(fxBox.querySelector("p"), "The engine did not answer: the plug-ins are listed once it does");
    setText(instBox.querySelector("p"), "The engine did not answer: the plug-ins are listed once it does");
  });

  for (const box of [fxBox, instBox]) {
    box.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-rescan]");
      if (!b) return;
      for (const other of host.querySelectorAll<HTMLButtonElement>("[data-rescan]")) {
        other.disabled = true;
        setText(other, "Scanning…");
      }
      setText(notice, "Scanning for plug-ins: a large suite can take a minute");
      load(true)
        .then(() => setText(notice, `Plug-ins scanned: ${fx.length} effects and ${inst.length} instruments`))
        .catch(() => {
          setText(notice, "The engine did not answer the scan");
          for (const other of host.querySelectorAll<HTMLButtonElement>("[data-rescan]")) {
            other.disabled = false;
            setText(other, "Scan again");
          }
        });
    });
  }

  for (const section of [plugFx, lib]) {
    section.addEventListener("click", (e) => {
      const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-show-tab]")?.dataset.showTab;
      if (tab) host.querySelector<HTMLButtonElement>(`.fw-pane-media .fw-pane-tab[data-tab="${tab}"]`)?.click();
    });
  }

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
