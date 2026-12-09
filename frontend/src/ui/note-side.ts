/**
 * v2.42.0: the note editor's side panel, beside the grid: Clip (the first clip in the editor: its start and length in
 * seconds, and Loop, its notes repeated a number of times with the clip lengthened to hold them), Notes (the selected
 * notes' pitch, velocity and length in beats, a field left empty when they differ) and Transform (transpose, quantize,
 * humanize and reverse, on the selected notes or every note when none is selected). Each change is one command on the
 * existing note commands (set-clip-bounds, set-clip-notes through the editor's apply), so each is one undo step; a
 * track whose instrument is rendered to media renders its clip again after a change of its bounds. The Panel button in
 * the editor's head shows it; it is kept by this browser.
 */
import type { Engine } from "../engine";
import type { Command, NoteEvent } from "../engine/document";
import { parseGrid } from "../engine/grid";
import { changeVelocity, noteName, parseNoteName, quantizeNotes } from "../engine/midi";
import { playsAsMidi, renderNotes, scheduleBounce } from "../audio/notes";
import { setText } from "../vendor/nodemode/dom-stable";
import { fpsOf } from "./midi-input";
import { GRIDS } from "./note-events";
import { transformNotes, type NoteEditor } from "./piano-roll";

const OPEN_KEY = "formwav.noteSide";

/** A small seeded generator (xorshift32), so a humanize can be told apart from the next one by its seed. */
function random(seed: number): () => number {
  let s = seed >>> 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

export function mountNoteSide(host: HTMLElement, engine: Engine, editor: NoteEditor): void {
  const panel = editor.panel;
  const head = panel.querySelector<HTMLElement>(".fw-piano-head");
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  const say = (text: string) => setText(notice, text);
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "fw-ibtn";
  toggle.dataset.noteSide = "";
  toggle.setAttribute("aria-pressed", "false");
  toggle.title = "Clip, Notes and Transform beside the grid";
  toggle.textContent = "Panel";
  head?.querySelector(".fw-piano-state")?.before(toggle);
  const side = document.createElement("aside");
  side.className = "fw-piano-side";
  side.hidden = true;
  side.setAttribute("aria-label", "Clip, notes and transform");
  const grids = GRIDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  side.innerHTML =
    `<section class="fw-ps-sec"><h3 class="fw-ps-title">Clip</h3><p class="fw-ps-note" data-v="clip"></p>` +
    `<label class="fw-ps-row">Start <input data-f="start" type="number" min="0" step="0.001" aria-label="Clip start in seconds"><span>s</span></label>` +
    `<label class="fw-ps-row">Length <input data-f="length" type="number" min="0.01" step="0.001" aria-label="Clip length in seconds"><span>s</span></label>` +
    `<div class="fw-ps-row">Loop <input data-f="loops" type="number" min="2" max="64" step="1" value="2" aria-label="Times the notes play"><span>times</span><button type="button" class="fw-ibtn" data-act="loop" title="Repeat the clip's notes, the clip lengthened to hold them">Loop</button></div></section>` +
    `<section class="fw-ps-sec"><h3 class="fw-ps-title">Notes</h3><p class="fw-ps-note" data-v="count"></p>` +
    `<label class="fw-ps-row">Pitch <input data-f="pitch" type="text" spellcheck="false" placeholder="C4 or 60" aria-label="Pitch of the selected notes"></label>` +
    `<label class="fw-ps-row">Velocity <input data-f="velocity" type="number" min="1" max="127" step="1" aria-label="Velocity of the selected notes"></label>` +
    `<label class="fw-ps-row">Length <input data-f="beats" type="number" min="0.01" step="0.25" aria-label="Length of the selected notes in beats"><span>beats</span></label></section>` +
    `<section class="fw-ps-sec"><h3 class="fw-ps-title">Transform</h3><p class="fw-ps-note">The selected notes, or every note when none is selected</p>` +
    `<div class="fw-ps-row"><input data-f="semis" type="number" min="-48" max="48" step="1" value="12" aria-label="Semitones"><span>st</span><button type="button" class="fw-ibtn" data-act="transpose">Transpose</button></div>` +
    `<div class="fw-ps-row"><select data-f="grid" aria-label="Quantize grid">${grids}</select><input data-f="strength" type="number" min="0" max="100" step="5" value="100" aria-label="Quantize strength in percent"><span>%</span><button type="button" class="fw-ibtn" data-act="quantize">Quantize</button></div>` +
    `<div class="fw-ps-row"><input data-f="hms" type="number" min="0" max="100" step="1" value="10" aria-label="Most a start moves, in ms"><span>ms</span><input data-f="hvel" type="number" min="0" max="64" step="1" value="8" aria-label="Most a velocity moves"><span>vel</span><button type="button" class="fw-ibtn" data-act="humanize">Humanize</button></div>` +
    `<div class="fw-ps-row"><button type="button" class="fw-ibtn" data-act="reverse" title="The notes' order in time reversed, the span they cover kept">Reverse</button></div></section>`;
  panel.append(side);
  const field = (f: string) => side.querySelector<HTMLInputElement>(`[data-f="${f}"]`) as HTMLInputElement;
  const gridPick = side.querySelector<HTMLSelectElement>('[data-f="grid"]') as HTMLSelectElement;
  gridPick.value = "1/16";

  const doc = () => engine.get("document");
  const bpm = () => doc().tempo?.bpm ?? 120;
  const beatFrames = () => (doc().sampleRate * 60) / bpm();
  // the first clip in the editor, as Clip shows it
  const firstClip = () => {
    const v = editor.view();
    const tg = v.targets[0];
    const track = tg ? doc().tracks.find((t) => t.id === tg.trackId) : undefined;
    const clip = track?.clips.find((c) => c.id === tg?.clipId);
    return tg && track && clip ? { tg, track, clip } : null;
  };
  const picked = () => {
    const v = editor.view();
    return v.selected.size ? [...v.selected].sort((a, b) => a - b) : v.notes.map((_, i) => i);
  };
  // a field shows the value its notes share, or nothing when they differ; one being typed in is left alone
  const show = (input: HTMLInputElement, value: string) => {
    if (document.activeElement !== input && input.value !== value) input.value = value;
  };
  const shared = <T,>(values: T[]): T | undefined => (values.length && values.every((x) => x === values[0]) ? values[0] : undefined);
  const paint = () => {
    if (side.hidden) return;
    const d = doc();
    const c = firstClip();
    const rate = d.sampleRate;
    setText(side.querySelector('[data-v="clip"]'), c ? `${c.clip.name ?? "Note clip"} on ${c.track.name}` : "Select a note clip");
    show(field("start"), c ? (c.clip.start / rate).toFixed(3) : "");
    show(field("length"), c ? (c.clip.length / rate).toFixed(3) : "");
    const v = editor.view();
    const sel = [...v.selected].map((i) => v.notes[i]).filter(Boolean);
    setText(side.querySelector('[data-v="count"]'), sel.length === 0 ? "No note selected" : sel.length === 1 ? "1 note selected" : `${sel.length} notes selected`);
    const pitch = shared(sel.map((n) => n.pitch));
    const vel = shared(sel.map((n) => n.velocity));
    const len = shared(sel.map((n) => n.length));
    show(field("pitch"), pitch === undefined ? "" : `${noteName(pitch)}`);
    show(field("velocity"), vel === undefined ? "" : String(vel));
    show(field("beats"), len === undefined ? "" : String(Number((len / beatFrames()).toFixed(3))));
    for (const f of ["pitch", "velocity", "beats"]) {
      const input = field(f);
      if (input.disabled !== !sel.length) input.disabled = !sel.length;
    }
  };

  const open = (on: boolean) => {
    side.hidden = !on;
    toggle.setAttribute("aria-pressed", String(on));
    try {
      localStorage.setItem(OPEN_KEY, on ? "1" : "0");
    } catch {
      // storage refused: the panel stays as set until the page reloads
    }
    paint();
  };
  toggle.addEventListener("click", () => open(side.hidden !== false));
  try {
    if (localStorage.getItem(OPEN_KEY) === "1") open(true);
  } catch {
    // nothing kept: the panel starts closed
  }
  editor.onChange(paint);
  engine.subscribe("document", paint);

  // a clip's bounds changed: a track played as MIDI hears it at once and bounces after; any other renders again
  const reshape = (trackId: string, clipId: string, commands: Command[], label: string) => {
    engine.dispatch(commands.length === 1 ? commands[0] : { type: "batch", commands, label });
    const track = doc().tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip) return;
    if (playsAsMidi(track.instrument)) scheduleBounce(engine);
    else void renderNotes(engine, trackId, clipId, clip.notes ?? []).catch((err) => say(`Not rendered: ${err instanceof Error ? err.message : String(err)}`));
    say(label);
  };
  const secondsOf = (input: HTMLInputElement) => {
    const s = Number(input.value);
    return Number.isFinite(s) ? s : NaN;
  };
  field("start").addEventListener("change", () => {
    const c = firstClip();
    const s = secondsOf(field("start"));
    if (!c || !(s >= 0)) return paint();
    const start = Math.round(s * doc().sampleRate);
    if (start === c.clip.start) return;
    reshape(c.track.id, c.clip.id, [{ type: "set-clip-bounds", trackId: c.track.id, clipId: c.clip.id, start, sourceIn: c.clip.sourceIn, length: c.clip.length }], "Moved the note clip");
  });
  field("length").addEventListener("change", () => {
    const c = firstClip();
    const s = secondsOf(field("length"));
    if (!c || !(s > 0)) return paint();
    const length = Math.max(1, Math.round(s * doc().sampleRate));
    if (length === c.clip.length) return;
    reshape(c.track.id, c.clip.id, [{ type: "set-clip-bounds", trackId: c.track.id, clipId: c.clip.id, start: c.clip.start, sourceIn: c.clip.sourceIn, length }], "Changed the note clip's length");
  });

  // Loop: the notes inside the clip played `times` times in a row, the clip that many times as long
  const loop = () => {
    const c = firstClip();
    if (!c) return say("Select a note clip first");
    const times = Math.round(Number(field("loops").value));
    if (!(times >= 2 && times <= 64)) return say("Loop takes 2 to 64 times");
    const period = Math.max(1, Math.round(c.clip.length / c.tg.ratio));
    const from = c.clip.sourceIn;
    const inside = (c.clip.notes ?? []).filter((n) => n.at >= from && n.at < from + period);
    if (!inside.length) return say("The clip has no notes to loop");
    const notes: NoteEvent[] = [];
    for (let k = 0; k < times; k++) for (const n of inside) notes.push({ ...n, at: n.at + k * period });
    const others = (c.clip.notes ?? []).filter((n) => n.at < from);
    reshape(
      c.track.id,
      c.clip.id,
      [
        { type: "set-clip-bounds", trackId: c.track.id, clipId: c.clip.id, start: c.clip.start, sourceIn: c.clip.sourceIn, length: c.clip.length * times },
        { type: "set-clip-notes", trackId: c.track.id, clipId: c.clip.id, notes: [...others, ...notes] },
      ],
      `Looped the notes ${times} times`,
    );
  };

  // the Notes fields: each sets its value on every selected note, one undo step
  const setSelected = (fn: (n: NoteEvent) => NoteEvent, label: string) => {
    const v = editor.view();
    if (!v.selected.size) return;
    const next = v.notes.map((n, i) => (v.selected.has(i) ? fn(n) : n));
    void editor.apply(next, [...v.owner], label, v.selected).then((done) => done && say(label));
  };
  field("pitch").addEventListener("change", () => {
    const text = field("pitch").value.trim();
    const p = /^\d+$/.test(text) ? Number(text) : parseNoteName(text);
    if (p === null || !(p >= 0 && p <= 127)) {
      say("A pitch is a note name such as C4 or F#3, or a number from 0 to 127");
      return paint();
    }
    setSelected((n) => ({ ...n, pitch: p }), "Set the notes' pitch");
  });
  field("velocity").addEventListener("change", () => {
    const vel = Math.round(Number(field("velocity").value));
    if (!(vel >= 1 && vel <= 127)) return paint();
    setSelected((n) => ({ ...n, velocity: vel }), "Set the notes' velocity");
  });
  field("beats").addEventListener("change", () => {
    const beats = Number(field("beats").value);
    if (!(beats > 0)) return paint();
    const frames = Math.max(1, Math.round(beats * beatFrames()));
    setSelected((n) => ({ ...n, length: frames }), "Set the notes' length");
  });

  // Transform: on the picked notes (the selection, or every note), one undo step each
  const transform = (act: string) => {
    const v = editor.view();
    if (!v.targets.length || !v.notes.length) return say("Select a note clip with notes first");
    const which = picked();
    const next = v.notes.map((n) => ({ ...n }));
    let label = "";
    if (act === "transpose" || act === "reverse") {
      const semis = Math.round(Number(field("semis").value));
      if (act === "transpose" && !(Math.abs(semis) <= 48 && semis !== 0)) return say("Transpose takes -48 to 48 semitones");
      const changed = transformNotes(which.map((i) => v.notes[i]), act, null, semis);
      which.forEach((i, k) => {
        next[i] = changed[k];
      });
      label = act === "transpose" ? `Transposed the notes ${semis > 0 ? "up" : "down"} ${Math.abs(semis)} semitone${Math.abs(semis) === 1 ? "" : "s"}` : "Reversed the notes";
    } else if (act === "quantize") {
      const grid = parseGrid(gridPick.value);
      const strength = Math.min(100, Math.max(0, Number(field("strength").value) || 0)) / 100;
      if (!grid) return;
      const q = quantizeNotes(doc(), next, new Set(which), { grid, strength, swing: 0, ends: false }, fpsOf(doc()));
      q.forEach((n, i) => {
        next[i] = n;
      });
      label = `Quantized to ${gridPick.selectedOptions[0]?.textContent ?? gridPick.value}`;
    } else if (act === "humanize") {
      const ms = Math.min(100, Math.max(0, Number(field("hms").value) || 0));
      const amount = Math.min(64, Math.max(0, Math.round(Number(field("hvel").value) || 0)));
      const seed = (Date.now() ^ (which.length * 2654435761)) >>> 0;
      const rnd = random(seed);
      const spread = (ms / 1000) * doc().sampleRate;
      for (const i of which) next[i] = { ...next[i], at: Math.max(0, Math.round(next[i].at + (rnd() * 2 - 1) * spread)) };
      const withVel = amount ? changeVelocity(next, new Set(which), { kind: "humanize", amount, seed }) : next;
      withVel.forEach((n, i) => {
        next[i] = n;
      });
      label = "Humanized the notes";
    }
    if (!label) return;
    void editor.apply(next, [...v.owner], label, v.selected).then((done) => say(done ? label : "The notes did not change"));
  };
  side.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "loop") loop();
    else if (act) transform(act);
  });
}
