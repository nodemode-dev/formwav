import type { Engine } from "../engine";
import type { Instrument, NoteEvent, StepPattern } from "../engine/document";
import type { Player } from "../audio/player";
import { renderNotes, renderPlainNotes } from "../audio/notes";
import { setText } from "../vendor/nodemode/dom-stable";
import { patternNotes } from "./step-sequencer";
import { upload } from "./sampler-zones";

/**
 * Issue #48, the beat maker: a pattern window with a kit loaded from the start. Rows are drum sounds on the General
 * MIDI map (Kick, Clap, Closed hat, Snare first; Open hat, toms, ride, crash, rim and cowbell can be added), sixteen
 * steps a bar in four beats, each row with its mute; a click lights a step, Shift-click cycles accent, normal and
 * ghost. The kit is the Sampler loaded with formwav's own drum samples (public/kits/formwav), the Drum synth, or any
 * installed plug-in instrument. Play loops
 * the pattern on the kit through the live instrument, the step in play lit; Place puts it at the playhead as a note
 * clip on the Beats track (made with the kit when there is none), rendered through it, so the note editor, the
 * mixer and exports treat it as any note clip. Patterns are kept in the session with the step sequencer's.
 */

const STEPS = 16;
const SOUNDS: readonly [number, string][] = [
  [36, "Kick"],
  [39, "Clap"],
  [42, "Closed hat"],
  [38, "Snare"],
  [46, "Open hat"],
  [45, "Low tom"],
  [48, "High tom"],
  [51, "Ride"],
  [49, "Crash"],
  [37, "Rim"],
  [56, "Cowbell"],
];
const KIT_FILES: readonly [number, string][] = [
  [36, "kick"],
  [37, "rim"],
  [38, "snare"],
  [39, "clap"],
  [42, "closed-hat"],
  [45, "low-tom"],
  [46, "open-hat"],
  [48, "high-tom"],
  [49, "crash"],
  [51, "ride"],
  [56, "cowbell"],
];
const LEVELS = [127, 100, 60];
const nameOf = (pitch: number) => SOUNDS.find(([p]) => p === pitch)?.[1] ?? `Note ${pitch}`;
const level = (v: number) => (v >= 127 ? "hi" : v <= 60 ? "lo" : "mid");

export function mountBeatMaker(host: HTMLElement, engine: Engine, player: Player): void {
  const anchor = host.querySelector<HTMLElement>(".fw-pane-timeline .fw-dock-anchor");
  const view = host.querySelector<HTMLElement>('.fw-tool-tray [data-group="view"]');
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  if (!anchor || !view) return;

  const panel = document.createElement("section");
  panel.className = "fw-editor-panel fw-beats";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Beats");
  panel.innerHTML =
    `<div class="fw-beats-head"><label class="fw-sam-opt"><span>Kit</span><select data-beats-kit aria-label="The kit the pattern plays on"><option value="sampler" selected>Sampler (built-in kit)</option><option value="drums">Drum synth (built in)</option></select></label>` +
    `<label class="fw-sam-opt"><span>Bars</span><input type="number" min="1" max="16" step="1" value="1" data-beats-bars aria-label="Bars to repeat the pattern for"></label>` +
    `<label class="fw-sam-opt"><span>Swing %</span><input type="number" min="50" max="75" step="0.5" value="50" data-beats-swing aria-label="Swing on the off-beat sixteenths, 50 straight to 75"></label>` +
    `<button type="button" class="fw-ibtn" data-beats-act="play" aria-pressed="false">Play</button><button type="button" class="fw-ibtn fw-btn-export" data-beats-act="place" title="Put the pattern at the playhead as a note clip on the Beats track">Place at playhead</button><button type="button" class="fw-ibtn" data-beats-act="clear">Clear</button>` +
    `<select data-beats-saved aria-label="Patterns kept in this session"><option value="">Patterns in this session</option></select><button type="button" class="fw-ibtn" data-beats-act="save">Save</button></div>` +
    `<div class="fw-beats-rack" role="grid" aria-label="Steps"></div>` +
    `<div class="fw-beats-foot"><select data-beats-add aria-label="Add a row"><option value="">Add a row…</option>${SOUNDS.map(([p, n]) => `<option value="${p}">${n}</option>`).join("")}</select><span class="fw-steps-hint">Click a step to light it; Shift-click a lit step for accent, normal or ghost.</span></div>`;
  anchor.before(panel);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "fw-mode";
  toggle.dataset.beats = "";
  toggle.setAttribute("aria-pressed", "false");
  toggle.hidden = true;
  toggle.textContent = "Beats";
  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-pressed", String(!panel.hidden));
    if (panel.hidden) stop();
  });
  view.append(toggle);

  const rack = panel.querySelector<HTMLElement>(".fw-beats-rack") as HTMLElement;
  const kitPick = panel.querySelector<HTMLSelectElement>("[data-beats-kit]") as HTMLSelectElement;
  const saved = panel.querySelector<HTMLSelectElement>("[data-beats-saved]") as HTMLSelectElement;
  const playButton = panel.querySelector<HTMLButtonElement>('[data-beats-act="play"]') as HTMLButtonElement;
  const num = (sel: string, lo: number, hi: number, d: number) => {
    const v = Number(panel.querySelector<HTMLInputElement>(sel)?.value);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  };

  let pitches = [36, 39, 42, 38];
  let steps: number[][] = pitches.map(() => Array(STEPS).fill(0));
  let muted = new Set<number>();
  let loaded = "";

  // the rack is built when its rows change; a step's press patches that one button
  const build = () => {
    rack.innerHTML = pitches
      .map(
        (p, r) =>
          `<div class="fw-beats-row" role="row" data-row="${r}" aria-label="${nameOf(p)}"><button type="button" class="fw-beats-mute" data-mute="${r}" aria-pressed="${muted.has(r)}" aria-label="Mute this row" title="Mute this row">M</button><span class="fw-beats-name">${nameOf(p)}</span><button type="button" class="fw-beats-remove" data-remove="${r}" aria-label="Remove this row" title="Remove this row">×</button>` +
          steps[r].map((v, s) => `<button type="button" class="fw-step fw-beats-step" role="gridcell" data-row="${r}" data-step="${s}" data-beat="${Math.floor(s / 4) % 2}" aria-pressed="${v > 0}"${v > 0 ? ` data-vel="${level(v)}"` : ""} aria-label="Step ${s + 1}"></button>`).join("") +
          `</div>`,
      )
      .join("");
  };
  const listSaved = () => {
    const list = engine.get("document").patterns ?? [];
    const sig = list.map((p) => `${p.id}:${p.name}`).join("|") + `#${loaded}`;
    if (saved.dataset.sig === sig) return;
    saved.dataset.sig = sig;
    saved.replaceChildren(new Option("Patterns in this session", ""), ...list.map((p) => new Option(p.name, p.id, false, p.id === loaded)));
  };
  build();
  listSaved();
  engine.subscribe("document", listSaved);

  // the kit: the built-in Drum synth, or an installed plug-in instrument
  void fetch("/api/midi/instruments")
    .then((r) => (r.ok ? r.json() : []))
    .then((list: { id: string; name: string; format?: string }[]) => {
      for (const p of list) {
        const o = new Option(`${p.name} (${(p.format ?? "").toUpperCase()})`, p.id);
        o.setAttribute("translate", "no");
        kitPick.append(o);
      }
    })
    .catch(() => undefined);
  let sampled: Instrument | null = null;
  let loading: Promise<Instrument> | null = null;
  const loadKit = (): Promise<Instrument> =>
    (loading ??= (async () => {
      const zones = [];
      for (const [root, file] of KIT_FILES) {
        const res = await fetch(`/kits/formwav/${file}.wav`);
        if (!res.ok) throw new Error(`${file}.wav is missing (${res.status})`);
        const media = await upload(new File([await res.blob()], `${file}.wav`, { type: "audio/wav" }));
        zones.push({ media, root, lo: root, hi: root, velLo: 1, velHi: 127, name: file });
      }
      sampled = { kind: "sampler", media: zones[0].media, root: zones[0].root, zones, attack: 0.002, release: 0.3, name: "formwav kit" };
      return sampled;
    })().catch((err: unknown) => {
      loading = null;
      throw err;
    }));
  const kit = (): Instrument =>
    kitPick.value === "sampler" && sampled ? sampled : kitPick.value === "drums" || kitPick.value === "sampler" ? { kind: "drums", values: {} } : { kind: "plugin", id: kitPick.value, name: kitPick.selectedOptions[0]?.textContent?.replace(/ \([A-Z0-9 ]+\)$/, "") ?? kitPick.value };
  const ready = async (): Promise<Instrument | null> => {
    if (kitPick.value !== "sampler" || sampled) return kit();
    try {
      return await loadKit();
    } catch (err) {
      setText(notice, `Could not load the kit: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const pattern = (): StepPattern => ({
    id: loaded || `pattern-${Date.now().toString(36)}`,
    name: (engine.get("document").patterns ?? []).find((p) => p.id === loaded)?.name ?? `Beat ${(engine.get("document").patterns?.length ?? 0) + 1}`,
    pitches: [...pitches],
    steps: steps.map((row, r) => (muted.has(r) ? Array(STEPS).fill(0) : [...row])),
    bars: Math.round(num("[data-beats-bars]", 1, 16, 1)),
    swing: num("[data-beats-swing]", 50, 75, 50),
  });

  // Play: the pattern looped on the kit through the live instrument, the step in play marked on the rack
  let timer = 0;
  let at = 0;
  let lit: HTMLElement[] = [];
  const mark = (s: number) => {
    for (const el of lit) el.removeAttribute("data-now");
    lit = [...rack.querySelectorAll<HTMLElement>(`.fw-beats-step[data-step="${s}"]`)];
    for (const el of lit) el.setAttribute("data-now", "");
  };
  const stop = () => {
    window.clearTimeout(timer);
    timer = 0;
    for (const el of lit) el.removeAttribute("data-now");
    lit = [];
    player.liveAllOff();
    if (playButton.getAttribute("aria-pressed") !== "false") playButton.setAttribute("aria-pressed", "false");
    setText(playButton, "Play");
  };
  const tick = () => {
    const doc = engine.get("document");
    const sixteenth = 60000 / Math.max(1, doc.tempo?.bpm ?? 120) / 4;
    const swing = (num("[data-beats-swing]", 50, 75, 50) / 100 - 0.5) * 2 * sixteenth;
    const s = at % STEPS;
    mark(s);
    steps.forEach((row, r) => {
      const v = row[s] ?? 0;
      if (v <= 0 || muted.has(r)) return;
      const p = pitches[r];
      const fire = () => {
        void player.liveNote(p, v);
        window.setTimeout(() => void player.liveNote(p, 0), sixteenth * 0.8);
      };
      if (s % 2 && swing > 0) window.setTimeout(fire, swing);
      else fire();
    });
    at++;
    timer = window.setTimeout(tick, sixteenth);
  };

  const beatsTrack = () => {
    const doc = engine.get("document");
    const want = JSON.stringify(kit());
    return doc.tracks.find((t) => t.name === "Beats" && JSON.stringify(t.instrument ?? null) === want) ?? doc.tracks.find((t) => t.name === "Beats");
  };

  panel.addEventListener("change", (e) => {
    const t = e.target as HTMLElement;
    if (t.matches("[data-beats-add]")) {
      const sel = t as HTMLSelectElement;
      const p = Number(sel.value);
      sel.value = "";
      if (!Number.isFinite(p) || p <= 0 || pitches.length >= 16) return;
      pitches.push(p);
      steps.push(Array(STEPS).fill(0));
      build();
      return;
    }
    if (t === kitPick) {
      void ready().then((inst) => inst && player.useLiveInstrument(inst));
      return;
    }
    if (t === saved) {
      const pat = (engine.get("document").patterns ?? []).find((p) => p.id === saved.value);
      if (!pat) return;
      loaded = pat.id;
      pitches = pat.pitches.map((p) => Math.min(127, Math.max(0, p)));
      steps = pat.steps.map((row) => Array.from({ length: STEPS }, (_, s) => Math.min(127, Math.max(0, row[s] ?? 0))));
      muted = new Set();
      (panel.querySelector("[data-beats-bars]") as HTMLInputElement).value = String(pat.bars);
      (panel.querySelector("[data-beats-swing]") as HTMLInputElement).value = String(pat.swing);
      build();
      setText(notice, `Loaded ${pat.name}`);
    }
  });

  panel.addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    const cell = t.closest<HTMLButtonElement>(".fw-beats-step");
    if (cell) {
      const r = Number(cell.dataset.row);
      const s = Number(cell.dataset.step);
      const v = steps[r][s];
      steps[r][s] = (e as MouseEvent).shiftKey && v > 0 ? LEVELS[(LEVELS.indexOf(v) + 1) % LEVELS.length] ?? 100 : v > 0 ? 0 : 100;
      const now = steps[r][s];
      cell.setAttribute("aria-pressed", String(now > 0));
      if (now > 0) cell.dataset.vel = level(now);
      else delete cell.dataset.vel;
      if (now > 0 && !timer) {
        const pitch = pitches[r];
        void ready().then((inst) => {
          if (!inst) return;
          player.useLiveInstrument(inst);
          void player.liveNote(pitch, now);
          window.setTimeout(() => void player.liveNote(pitch, 0), 150);
        });
      }
      return;
    }
    const mute = t.closest<HTMLButtonElement>("[data-mute]");
    if (mute) {
      const r = Number(mute.dataset.mute);
      if (muted.has(r)) muted.delete(r);
      else muted.add(r);
      mute.setAttribute("aria-pressed", String(muted.has(r)));
      return;
    }
    const remove = t.closest<HTMLButtonElement>("[data-remove]");
    if (remove) {
      const r = Number(remove.dataset.remove);
      pitches.splice(r, 1);
      steps.splice(r, 1);
      muted = new Set([...muted].filter((m) => m !== r).map((m) => (m > r ? m - 1 : m)));
      build();
      return;
    }
    const act = t.closest<HTMLElement>("[data-beats-act]")?.dataset.beatsAct;
    if (act === "play") {
      if (timer) return stop();
      const inst = await ready();
      if (!inst || timer) return;
      player.useLiveInstrument(inst);
      at = 0;
      playButton.setAttribute("aria-pressed", "true");
      setText(playButton, "Stop");
      tick();
    } else if (act === "clear") {
      steps = steps.map(() => Array(STEPS).fill(0));
      build();
    } else if (act === "save") {
      const pat = pattern();
      engine.dispatch({ type: "save-pattern", pattern: pat });
      loaded = pat.id;
      listSaved();
      setText(notice, `Kept ${pat.name} in the session`);
    } else if (act === "place") {
      const pat = pattern();
      const doc = engine.get("document");
      const rate = doc.sampleRate;
      const bpm = doc.tempo?.bpm ?? 120;
      const notes: NoteEvent[] = patternNotes(pat.steps, pat.pitches, pat.bars, bpm, rate, pat.swing);
      if (!notes.length) return setText(notice, "Light at least one step to place the pattern");
      const inst = await ready();
      if (!inst) return;
      let track = beatsTrack();
      if (!track) {
        engine.dispatch({ type: "add-track", name: "Beats" });
        track = engine.get("document").tracks.at(-1);
        // a full kit on one beat peaked at 1.19 (measured): the new track starts 3 dB down so it does not clip
        if (track) engine.dispatch({ type: "set-track-gain", trackId: track.id, gainDb: -3 });
      }
      if (!track) return;
      const trackId = track.id;
      if (JSON.stringify(track.instrument ?? null) !== JSON.stringify(inst)) engine.dispatch({ type: "set-track-instrument", trackId, instrument: inst });
      const bars = pat.bars;
      const seconds = (bars * (doc.tempo?.beatsPerBar ?? 4) * 60) / bpm;
      try {
        const media = await renderPlainNotes(engine, notes, rate, seconds, "Beats");
        const before = new Set(engine.get("document").tracks.flatMap((x) => x.clips.map((c) => c.id)));
        engine.dispatch({ type: "import-media", media, at: engine.get("transport").positionSamples, trackId, notes });
        const made = engine.get("document").tracks.find((x) => x.id === trackId)?.clips.find((c) => !before.has(c.id));
        if (made) await renderNotes(engine, trackId, made.id, notes);
        setText(notice, `Placed a beat on ${track.name}: ${notes.length} hits at ${bpm} BPM`);
      } catch (err) {
        setText(notice, `Could not place the beat: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
}
