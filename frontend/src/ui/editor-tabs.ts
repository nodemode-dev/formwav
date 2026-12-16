/**
 * The editor's Effects, Synth and Pads tabs, after the approved target (research/ui_reference). Effects shows the
 * selected clip's track's realtime chain as cards with knobs: a knob is dragged up or down, or stepped with the arrow
 * keys, and its value is set on release through set-track-fx, as the Inspector's fields set it, within the ranges the
 * Inspector allows (the audio core skips a stage outside them); a card is bypassed or removed, and the last card adds
 * an effect. Synth's two octaves of keys, Pads' sixteen pads and the touchpad play the live instrument
 * (player.liveNote, the instrument MIDI input plays), heard whether the transport runs or not. Each panel is a dock
 * panel: its toggle flips its hidden flag, so the dock's tabs and its one-at-a-time rule treat it like the others.
 */
import type { Engine } from "../engine";
import { CHORD_NAMES, cleanFx, cleanSynth, DEFAULT_SYNTH, type Instrument, type MidiFx, type RackChain, type SynthPatch, type Track, type TrackFx } from "../engine/document";
import { PROCESSOR_BY_ID, PROCESSORS, processorValues } from "../engine/processors";
import { INSTRUMENT_NAMES, INSTRUMENT_PARAMS, instrumentValues, isInstrumentKind, type InstrumentKind } from "../engine/instruments";
import { mixBusFor, type Player } from "../audio/player";
import { renderNotes, scheduleBounce } from "../audio/notes";
import { loadDeviceGroups, saveDeviceGroups, type DeviceGroup } from "../io/device-groups-client";
import { setText } from "../vendor/nodemode/dom-stable";

type Param = [key: string, label: string, min: number, max: number, unit: string, log?: boolean, steps?: string[]];
interface Kind {
  label: string;
  sub: string;
  params: Param[];
  init: Record<string, number>;
}

const FREQ: Param = ["freq", "Frequency", 20, 20000, "Hz", true];
export const KINDS: Record<string, Kind> = {
  highpass: { label: "High-pass", sub: "Cuts below", params: [FREQ, ["q", "Q", 0.1, 18, ""]], init: { freq: 100, gainDb: 0, q: 0.707 } },
  lowpass: { label: "Low-pass", sub: "Cuts above", params: [FREQ, ["q", "Q", 0.1, 18, ""]], init: { freq: 8000, gainDb: 0, q: 0.707 } },
  peak: { label: "Peak EQ", sub: "Boosts or cuts a band", params: [FREQ, ["gainDb", "Gain", -24, 24, "dB"], ["q", "Q", 0.1, 18, ""]], init: { freq: 1000, gainDb: 0, q: 1 } },
  lowshelf: { label: "Low shelf", sub: "Lows up or down", params: [FREQ, ["gainDb", "Gain", -24, 24, "dB"]], init: { freq: 200, gainDb: 0, q: 0.707 } },
  highshelf: { label: "High shelf", sub: "Highs up or down", params: [FREQ, ["gainDb", "Gain", -24, 24, "dB"]], init: { freq: 6000, gainDb: 0, q: 0.707 } },
  compressor: { label: "Compressor", sub: "Evens the level", params: [["thresholdDb", "Threshold", -60, 0, "dB"], ["ratio", "Ratio", 1, 20, ":1"], ["makeupDb", "Makeup", 0, 24, "dB"]], init: { thresholdDb: -20, ratio: 4, attackMs: 10, releaseMs: 150, makeupDb: 0 } },
  denoise: { label: "Denoise", sub: "Lowers steady noise", params: [["reductionDb", "Reduction", 0, 40, "dB"], ["sensitivityDb", "Sensitivity", -6, 12, "dB"]], init: { reductionDb: 12, sensitivityDb: 0 } },
  dehum: { label: "De-hum", sub: "Takes out mains hum", params: [["baseHz", "Hum", 20, 400, "Hz"], ["harmonics", "Harmonics", 1, 16, ""], ["q", "Q", 1, 200, ""]], init: { baseHz: 60, harmonics: 8, q: 30 } },
  dereverb: { label: "De-reverb", sub: "Takes down room echo", params: [["t60", "Reverb time", 0.2, 3, "s"], ["reductionDb", "At most", 0, 30, "dB"]], init: { t60: 0.8, reductionDb: 6 } },
  declick: { label: "De-click", sub: "Repairs clicks", params: [["sensitivity", "Threshold", 3, 30, "x"], ["maxMs", "Longest click", 0.1, 2, "ms"]], init: { sensitivity: 8, maxMs: 1 } },
  voice: { label: "Dialogue isolate", sub: "Keeps only the voice", params: [["strength", "Strength", 0, 1, ""]], init: { strength: 1 } },
  reverb: { label: "Reverb", sub: "A room around it", params: [["room", "Room", 0, 1, ""], ["damping", "Damping", 0, 1, ""], ["width", "Width", 0, 1, ""]], init: { room: 0.5, damping: 0.5, width: 1 } },
  echo: { label: "Echo", sub: "Repeats that fade", params: [["delayMs", "Delay", 1, 2000, "ms"], ["feedback", "Feedback", 0, 0.95, ""], ["mix", "Mix", 0, 1, ""]], init: { delayMs: 300, feedback: 0.35, mix: 0.4 } },
  chorus: { label: "Chorus", sub: "Thickens it", params: [["rateHz", "Rate", 0.05, 5, "Hz"], ["depthMs", "Depth", 0, 10, "ms"], ["mix", "Mix", 0, 1, ""]], init: { rateHz: 0.8, depthMs: 3, mix: 0.5 } },
  limiter: { label: "Limiter", sub: "A ceiling for peaks", params: [["ceilingDb", "Ceiling", -30, 0, "dB"], ["releaseMs", "Release", 1, 1000, "ms"]], init: { ceilingDb: -1, releaseMs: 80 } },
  tremolo: { label: "Tremolo", sub: "A pulsing level", params: [["rateHz", "Rate", 0.05, 20, "Hz"], ["depth", "Depth", 0, 1, ""], ["spread", "Spread", 0, 1, ""]], init: { rateHz: 4, depth: 0.5, spread: 0 } },
  gate: { label: "Gate", sub: "Silences the gaps", params: [["thresholdDb", "Threshold", -80, 0, "dB"], ["releaseMs", "Release", 1, 2000, "ms"], ["rangeDb", "Range", -80, 0, "dB"]], init: { thresholdDb: -40, releaseMs: 100, rangeDb: -60 } },
  phaser: { label: "Phaser", sub: "A sweeping notch", params: [["rateHz", "Rate", 0.05, 10, "Hz"], ["depth", "Depth", 0, 1, ""], ["feedback", "Feedback", 0, 0.9, ""]], init: { rateHz: 0.5, depth: 1, feedback: 0.5 } },
  flanger: { label: "Flanger", sub: "A jet-like sweep", params: [["rateHz", "Rate", 0.05, 5, "Hz"], ["depthMs", "Depth", 0, 5, "ms"], ["feedback", "Feedback", -0.9, 0.9, ""]], init: { rateHz: 0.25, depthMs: 3, feedback: 0.5 } },
};

/** The studio processors' groups as the browser names them. */
export const PROCESSOR_GROUPS: Record<string, string> = { Eq: "EQ", Dynamics: "Dynamics", Reverb: "Reverb", Delay: "Delay", Modulation: "Modulation", Harmonic: "Harmonic", Pitch: "Pitch", Utility: "Utility" };
const UNITS: Record<string, string> = { Db: "dB", Hz: "Hz", Ms: "ms", Percent: "%", Ratio: ":1", Semitones: "st", Cents: "ct", Seconds: "s" };
const processorKinds = new Map<string, Kind>();

/** A processor's card: its parameters from the core's table, switches and choices stepped through their names. */
export function processorKind(id: string): Kind | undefined {
  const info = PROCESSOR_BY_ID.get(id);
  if (!info) return undefined;
  let k = processorKinds.get(id);
  if (!k) {
    const params: Param[] = info.params.map((p) => [p.id, p.name, p.min, p.max, UNITS[p.unit] ?? "", p.taper === "Log", p.unit === "Toggle" ? ["Off", "On"] : p.unit === "Choice" ? p.choices : undefined]);
    k = { label: info.name, sub: PROCESSOR_GROUPS[info.category] ?? "Utility", params, init: processorValues(info, undefined) };
    processorKinds.set(id, k);
  }
  return k;
}

const RACK_MIX: Param = ["mix", "Mix", 0, 1, ""];
/** v2.47.0: a plug-in's own parameters as knobs, by its engine name, for one with no editor of its own or whose
 *  editor could not open (issue #59); filled from the engine's list when such a card is first drawn. */
const pluginParams = new Map<string, { params: Param[]; init: Record<string, number> }>();
const kindOf = (f: TrackFx): Kind | undefined => (f.kind === "processor" ? processorKind(f.id) : f.kind === "plugin" ? { label: f.label || f.name, sub: "Plug-in", params: pluginParams.get(f.name)?.params ?? [], init: pluginParams.get(f.name)?.init ?? {} } : f.kind === "rack" ? { label: f.name, sub: f.chains.length === 1 ? "Rack · 1 chain" : `Rack · ${f.chains.length} chains`, params: [RACK_MIX], init: { mix: 1 } } : KINDS[f.kind]);
/** v2.42.0: a rack chain's own knobs, its level and its place left to right. */
const CHAIN_PARAMS: Param[] = [["gainDb", "Level", -60, 12, "dB"], ["pan", "Pan", -1, 1, ""]];
const CHAIN_KIND: Kind = { label: "Chain", sub: "Rack chain", params: CHAIN_PARAMS, init: { gainDb: 0, pan: 0 } };
/** A new rack: two chains at full level, the first dry and the second with a reverb, all of them heard. */
export function newRack(): TrackFx {
  return { kind: "rack", name: "Rack", mix: 1, chains: [{ name: "Chain 1", gainDb: 0, pan: 0, fx: [] }, { name: "Chain 2", gainDb: -6, pan: 0, fx: [{ kind: "reverb", room: 0.6, damping: 0.5, mix: 1, width: 1 }] }] };
}
const valuesOf = (f: TrackFx): Record<string, number> => (f.kind === "processor" ? f.values : f.kind === "plugin" ? f.values ?? {} : (f as unknown as Record<string, number>));
/** A knob's new value on a device: a processor's and a plug-in's go in their values, the others' in their own field. */
const withValue = (f: TrackFx, key: string, value: number): TrackFx => (f.kind === "processor" ? { ...f, values: { ...f.values, [key]: value } } : f.kind === "plugin" ? { ...f, values: { ...f.values, [key]: value } } : ({ ...f, [key]: value } as TrackFx));

// the device panel's MIDI effects: each one's knobs (the arpeggio's mode stepped through its names), as the catalogue ranges them
const ARP_MODES = ["up", "down", "updown", "downup", "order", "random"] as const;
const ARP_TIMINGS = ["sync", "free", "sort"] as const;
const CHORD_LABELS = ["Note only", "Major", "Minor", "Sus2", "Sus4", "Diminished", "Augmented", "Major 7th", "Minor 7th", "Dominant 7th", "Add 9", "Power (5th)", "Octave"];
export const MIDI_KINDS: Record<MidiFx["kind"], Kind> = {
  transpose: { label: "Transpose", sub: "MIDI effect", params: [["semitones", "Semitones", -48, 48, "st"]], init: { semitones: 0 } },
  velocity: { label: "Velocity", sub: "MIDI effect", params: [["scale", "Scale", 0, 4, ""], ["offset", "Offset", -127, 127, ""]], init: { scale: 1, offset: 0 } },
  quantize: { label: "Quantize", sub: "MIDI effect", params: [["beats", "Grid beats", 0.0625, 4, "", true], ["strength", "Strength", 0, 1, ""]], init: { beats: 0.25, strength: 1 } },
  duration: { label: "Duration", sub: "MIDI effect", params: [["percent", "Percent", 10, 400, "%"]], init: { percent: 100 } },
  delay: { label: "Delay", sub: "MIDI effect", params: [["ms", "Milliseconds", -1000, 1000, "ms"]], init: { ms: 0 } },
  arpeggio: { label: "Arpeggio", sub: "MIDI effect", params: [["mode", "Direction", 0, 5, "", false, ["Up", "Down", "Up and down", "Down and up", "As played", "Random"]], ["chord", "Chord", 0, 12, "", false, CHORD_LABELS], ["timing", "Mode", 0, 2, "", false, ["Sync", "Free", "Sort"]], ["beats", "Step beats", 0.015625, 4, "", true], ["octaves", "Octaves", 1, 4, "", false, ["1", "2", "3", "4"]], ["gate", "Gate percent", 10, 100, "%"]], init: { mode: 0, chord: 0, timing: 0, beats: 0.25, octaves: 1, gate: 80 } },
  chord: { label: "Chord", sub: "MIDI effect", params: [["chord", "Chord", 0, 12, "", false, CHORD_LABELS], ["inversion", "Inversion", 0, 3, "", false, ["Root", "1st inversion", "2nd inversion", "3rd inversion"]]], init: { chord: 1, inversion: 0 } },
};
const MIDI_INT = new Set(["semitones", "offset", "percent", "ms", "gate"]);
const midiValues = (f: MidiFx): Record<string, number> =>
  f.kind === "arpeggio"
    ? { mode: Math.max(0, ARP_MODES.indexOf(f.mode)), chord: Math.max(0, CHORD_NAMES.indexOf(f.chord ?? "none")), timing: Math.max(0, ARP_TIMINGS.indexOf(f.timing ?? "sync")), beats: f.beats, octaves: f.octaves - 1, gate: f.gate }
    : f.kind === "chord"
      ? { chord: Math.max(0, CHORD_NAMES.indexOf(f.chord)), inversion: f.inversion }
      : (f as unknown as Record<string, number>);
const midiWith = (f: MidiFx, key: string, value: number): MidiFx => {
  if (f.kind === "chord") return key === "chord" ? { ...f, chord: CHORD_NAMES[Math.round(value)] ?? "major" } : { ...f, inversion: Math.round(value) };
  if (f.kind === "arpeggio" && key === "chord") {
    const chord = CHORD_NAMES[Math.round(value)] ?? "none";
    const { chord: _c, ...rest } = f;
    return chord === "none" ? rest : { ...rest, chord };
  }
  if (f.kind === "arpeggio" && key === "timing") {
    const timing = ARP_TIMINGS[Math.round(value)] ?? "sync";
    const { timing: _t, ...rest } = f;
    return timing === "sync" ? rest : { ...rest, timing };
  }
  if (f.kind === "arpeggio") return key === "mode" ? { ...f, mode: ARP_MODES[Math.round(value)] ?? "up" } : key === "octaves" ? { ...f, octaves: Math.round(value) + 1 } : { ...f, [key]: MIDI_INT.has(key) ? Math.round(value) : value };
  return { ...f, [key]: MIDI_INT.has(key) ? Math.round(value) : value } as MidiFx;
};
const MIDI_DEFAULT: Record<MidiFx["kind"], MidiFx> = {
  transpose: { kind: "transpose", semitones: 0 },
  velocity: { kind: "velocity", scale: 1, offset: 0 },
  quantize: { kind: "quantize", beats: 0.25, strength: 1 },
  duration: { kind: "duration", percent: 100 },
  delay: { kind: "delay", ms: 0 },
  arpeggio: { kind: "arpeggio", mode: "up", beats: 0.25, octaves: 1, gate: 80 },
  chord: { kind: "chord", chord: "major", inversion: 0 },
};
// a built-in instrument's knobs from the core's table (engine/instruments.ts), a wave or a choice stepped by its index
const instrumentKind = (kind: InstrumentKind): Kind => ({
  label: INSTRUMENT_NAMES[kind],
  sub: "Instrument",
  params: INSTRUMENT_PARAMS[kind].map((q): Param => [q.id, q.name, q.min, q.max, ["Hz", "ms", "s", "dB", "st", "ct"].includes(q.unit) ? q.unit : "", q.unit === "Hz" && q.min > 0, q.unit === "wave" ? ["Sine", "Triangle", "Saw", "Square"] : q.unit === "table" ? ["1", "2", "3", "4"] : undefined]),
  init: Object.fromEntries(INSTRUMENT_PARAMS[kind].map((q) => [q.id, q.default])),
});

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const noteName = (p: number) => `${NAMES[p % 12]}${Math.floor(p / 12) - 1}`;
const PENTA = [0, 3, 5, 7, 10];

const toT = (v: number, p: Param) => (p[5] ? Math.log(v / p[2]) / Math.log(p[3] / p[2]) : (v - p[2]) / (p[3] - p[2]));
const fromT = (t: number, p: Param) => {
  const c = Math.min(1, Math.max(0, t));
  return p[5] ? p[2] * Math.pow(p[3] / p[2], c) : p[2] + c * (p[3] - p[2]);
};
const fmt = (v: number, unit: string) => {
  if (unit === "Hz") return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} kHz` : `${v < 10 ? v.toFixed(2) : Math.round(v)} Hz`;
  if (unit === "dB") return `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;
  if (unit === ":1") return `${v.toFixed(1)}:1`;
  if (unit === "ms") return `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
  if (unit === "%") return `${Math.round(v)}%`;
  if (unit === "s") return `${v.toFixed(2)} s`;
  if (unit === "st" || unit === "ct") return `${v > 0 ? "+" : ""}${Math.round(v)} ${unit}`;
  return v.toFixed(2);
};
const shown = (v: number, p: Param) => (p[6] ? p[6][Math.round(v)] ?? "" : fmt(v, p[4]));
const arc = (t: number) => {
  const pt = (deg: number) => {
    const a = (deg * Math.PI) / 180;
    return `${(24 + 17 * Math.sin(a)).toFixed(2)} ${(24 - 17 * Math.cos(a)).toFixed(2)}`;
  };
  const span = 270 * Math.min(1, Math.max(0.002, t));
  return `M ${pt(-135)} A 17 17 0 ${span > 180 ? 1 : 0} 1 ${pt(-135 + span)}`;
};
const TRACK_ARC = arc(1);
interface SynthParam {
  key: "attack" | "release" | "cutoff" | "resonance";
  label: string;
  min: number;
  max: number;
}
const SYNTH_PARAMS: SynthParam[] = [
  { key: "attack", label: "Attack", min: 0.001, max: 2 },
  { key: "release", label: "Release", min: 0.01, max: 5 },
  { key: "cutoff", label: "Cutoff", min: 40, max: 20000 },
  { key: "resonance", label: "Resonance", min: 0.5, max: 12 },
];
const SYNTH_PRESETS: SynthPatch[] = [
  DEFAULT_SYNTH,
  { name: "Glass pad", wave: "saw", attack: 0.25, decay: 0.6, sustain: 0.8, release: 1.2, cutoff: 2400, resonance: 4 },
  { name: "Pluck", wave: "saw", attack: 0.002, decay: 0.25, sustain: 0, release: 0.2, cutoff: 3200, resonance: 2 },
  { name: "Warm bass", wave: "saw", attack: 0.005, decay: 0.3, sustain: 0.8, release: 0.15, cutoff: 600, resonance: 6 },
  { name: "Square lead", wave: "square", attack: 0.01, decay: 0.2, sustain: 0.7, release: 0.25, cutoff: 5000, resonance: 1.5 },
  { name: "Bell", wave: "sine", attack: 0.002, decay: 1.2, sustain: 0, release: 1.5, cutoff: 0, resonance: 0.707 },
];
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
const synthT = (p: SynthParam, v: number) => (p.key === "cutoff" && v <= 0 ? 1 : clamp01(Math.log(Math.max(p.min, v) / p.min) / Math.log(p.max / p.min)));
const synthV = (p: SynthParam, t: number) => (p.key === "cutoff" && t >= 0.995 ? 0 : p.min * (p.max / p.min) ** clamp01(t));
const synthFmt = (p: SynthParam, v: number) =>
  p.key === "cutoff" ? (v <= 0 ? "Open" : v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`) : p.key === "resonance" ? v.toFixed(1) : v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(1)} s`;
const glyph = (paths: string, w = 2.6) => `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" aria-hidden="true">${paths}</svg>`;
const POWER = glyph(`<path d="M12 3v8"></path><path d="M6.3 7.3a8 8 0 1011.4 0"></path>`);
const CROSS = glyph(`<path d="M6 6l12 12"></path><path d="M18 6L6 18"></path>`);
const PLUS = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14"></path><path d="M5 12h14"></path></svg>`;
const ARROW = `<svg width="28" height="14" viewBox="0 0 28 14" aria-hidden="true"><path d="M2 7h20" stroke="currentColor" stroke-width="2"></path><path d="M19 3l5 4-5 4" fill="none" stroke="currentColor" stroke-width="2"></path></svg>`;

function panel(cls: string, label: string): HTMLElement {
  const p = document.createElement("section");
  p.className = `fw-editor-panel ${cls}`;
  p.hidden = true;
  p.setAttribute("aria-label", label);
  return p;
}

export function mountEditorTabs(host: HTMLElement, engine: Engine, player: Player): void {
  const anchor = host.querySelector<HTMLElement>(".fw-pane-timeline .fw-dock-anchor");
  const view = host.querySelector<HTMLElement>('.fw-tool-tray [data-group="view"]');
  if (!anchor || !view) return;

  const chain = panel("fw-chain", "Devices");
  chain.innerHTML = `<div class="fw-chain-head"><select class="fw-dev-track" aria-label="Track whose devices are shown" translate="no"></select><span class="fw-chain-title"></span><span class="fw-chain-hint">Drag a knob up or down, or use the arrow keys; it applies when you let go. Drag a device by its name to move it.</span><select class="fw-dev-add" aria-label="Add a device"></select><button type="button" class="fw-ibtn fw-dev-save" title="Keep this track's audio effects as a group to drop onto any track">Save as group</button></div><div class="fw-chain-row"></div>`;
  const synth = panel("fw-synth", "Synth");
  const keys: string[] = [];
  const blacks: string[] = [];
  const whites = [0, 2, 4, 5, 7, 9, 11];
  for (let i = 0; i < 14; i++) {
    const pitch = 48 + Math.floor(i / 7) * 12 + whites[i % 7];
    keys.push(`<button type="button" class="fw-key" data-pitch="${pitch}" aria-label="${noteName(pitch)}" style="left: ${((i * 100) / 14).toFixed(3)}%"><span>${i % 7 === 0 ? noteName(pitch) : ""}</span></button>`);
    if ([0, 1, 3, 4, 5].includes(i % 7)) blacks.push(`<button type="button" class="fw-key fw-key-black" data-pitch="${pitch + 1}" aria-label="${noteName(pitch + 1)}" style="left: calc(${(((i + 0.68) * 100) / 14).toFixed(3)}% - 1px)"></button>`);
  }
  const synthKnob = (p: SynthParam) =>
    `<div class="fw-knob" data-synth-key="${p.key}" tabindex="0" role="slider" aria-label="${p.label}" aria-valuemin="0" aria-valuemax="1" aria-valuenow="0" title="Drag up or down, or use the arrow keys; it applies when you let go"><svg viewBox="0 0 48 48" aria-hidden="true"><path class="fw-knob-track" d="${TRACK_ARC}"></path><path class="fw-knob-arc" d="${arc(0)}"></path><circle cx="24" cy="24" r="11"></circle></svg><span class="fw-knob-value"></span><span class="fw-knob-label">${p.label}</span></div>`;
  synth.innerHTML = `<div class="fw-synth-side"><div class="fw-synth-top"><select class="fw-synth-preset" aria-label="Synth preset">${SYNTH_PRESETS.map((p) => `<option value="${p.name}">${p.name}</option>`).join("")}<option value="Custom">Custom</option></select><span class="fw-synth-chip" title="Any MIDI keyboard you plug in plays this synth too">MIDI keyboards play it too</span></div><div class="fw-seg fw-wave-seg" role="group" aria-label="Oscillator wave">${(["sine", "triangle", "saw", "square"] as const).map((w) => `<button type="button" class="fw-seg-btn" data-wave="${w}" aria-pressed="false">${w[0].toUpperCase()}${w.slice(1)}</button>`).join("")}</div><div class="fw-synth-knobs">${SYNTH_PARAMS.map(synthKnob).join("")}</div></div><div class="fw-keys" role="group" aria-label="Keys, C3 to B4">${keys.join("")}${blacks.join("")}</div>`;
  const pads = panel("fw-pads", "Pads");
  const padNotes = Array.from({ length: 16 }, (_, i) => 48 + Math.floor(i / 5) * 12 + PENTA[i % 5]);
  pads.innerHTML = `<div class="fw-pad-grid" role="group" aria-label="Pads, C minor pentatonic">${padNotes.map((p) => `<button type="button" class="fw-pad" data-pitch="${p}">${noteName(p)}</button>`).join("")}</div><div class="fw-touch-side"><div class="fw-touch-head"><span class="fw-synth-title">Touchpad</span><span class="fw-synth-hint" title="Hold to play. Across picks the note in C minor pentatonic, up plays it harder.">Across picks the note, up plays harder</span></div><button type="button" class="fw-touch" aria-label="Touchpad: across picks the note, up sets how hard it plays"><span class="fw-touch-dot"></span></button></div>`;
  for (const p of [chain, synth, pads]) anchor.before(p);

  const toggles: Array<[HTMLElement, string]> = [[chain, "data-chain"], [synth, "data-synth"], [pads, "data-pads"]];
  for (const [p, attr] of toggles) {
    const t = document.createElement("button");
    t.type = "button";
    t.className = "fw-mode";
    t.setAttribute(attr, "");
    t.setAttribute("aria-pressed", "false");
    t.hidden = true;
    t.textContent = p.getAttribute("aria-label") ?? "";
    t.addEventListener("click", () => {
      p.hidden = !p.hidden;
      t.setAttribute("aria-pressed", String(!p.hidden));
    });
    view.append(t);
  }

  // Devices: the track picked here, or the one last clicked in the lanes, or the selected clip's track (its lane's
  // place among the lanes, which follow the session's track order). Its instrument (a note track's), its MIDI effects
  // and its audio effects, in the order its notes and sound pass through them, each a card with knobs
  const row = chain.querySelector<HTMLElement>(".fw-chain-row") as HTMLElement;
  const title = chain.querySelector<HTMLElement>(".fw-chain-title");
  const trackPick = chain.querySelector<HTMLSelectElement>(".fw-dev-track") as HTMLSelectElement;
  const addPick = chain.querySelector<HTMLSelectElement>(".fw-dev-add") as HTMLSelectElement;
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  let pinned = "";
  const target = (): Track | null => {
    const doc = engine.get("document");
    const own = pinned ? doc.tracks.find((t) => t.id === pinned) : undefined;
    if (own) return own;
    const lanes = [...host.querySelectorAll<HTMLElement>(".fw-lane")];
    const lane = host.querySelector(".fw-clip[aria-selected='true']")?.closest<HTMLElement>(".fw-lane");
    const i = lane ? lanes.indexOf(lane) : -1;
    return doc.tracks[i >= 0 ? i : 0] ?? null;
  };
  const isNoteTrack = (t: Track) => !!t.instrument || !!t.midiFx?.length || t.clips.some((c) => c.notes !== undefined);
  const knobHtml = (g: string, i: number, k: Kind, p: Param, value: number, at = "") =>
    `<div class="fw-knob" data-g="${g}" data-i="${i}"${at} data-key="${p[0]}" tabindex="0" role="slider" aria-label="${k.label} · ${p[1]}" aria-valuemin="${p[2]}" aria-valuemax="${p[3]}" aria-valuenow="${value}"><svg viewBox="0 0 48 48" aria-hidden="true"><path class="fw-knob-track" d="${TRACK_ARC}"></path><path class="fw-knob-arc" d="${arc(toT(value, p))}"></path><circle cx="24" cy="24" r="11"></circle></svg><span class="fw-knob-value">${shown(value, p)}</span><span class="fw-knob-label">${p[1]}</span></div>`;
  const shell = (g: string, i: number, k: Kind, body: string, extra: string, tools: string) =>
    `<div class="fw-fx-card fw-dev-${g}${k.params.length > 3 ? " fw-fx-card-wide" : ""}" data-g="${g}" data-i="${i}"><div class="fw-fx-top" draggable="${g === "inst" ? "false" : "true"}" title="${g === "inst" ? "" : "Drag to move it in the chain"}"><span class="fw-fx-names"><span class="fw-fx-name"${g === "fx" && k.sub === "Plug-in" ? ' translate="no"' : ""}>${k.label.replace(/</g, "&lt;")}</span><span class="fw-fx-sub">${k.sub}</span></span>${extra}${tools}</div><div class="fw-fx-knobs">${body}</div></div><span class="fw-fx-link" aria-hidden="true">${ARROW}</span>`;
  const editButton = (g: string, i: number, open: boolean) => `<button type="button" class="fw-ibtn fw-dev-edit" data-g="${g}" data-i="${i}" title="Open its own window; what you set there is kept when you close it">${open ? "Done" : "Edit"}</button>`;
  // plug-in windows open now, by the plug-in's id, so their buttons read Done
  const editing = new Set<string>();
  // v2.47.0: plug-ins whose own window did not open, which show their parameters as knobs from then on
  const noEditor = new Set<string>();
  const fetching = new Set<string>();
  const wantsKnobs = (name: string) => plugins.has(name) && (!plugins.get(name)?.editor || noEditor.has(name));
  const loadParams = (name: string) => {
    if (pluginParams.has(name) || fetching.has(name)) return;
    fetching.add(name);
    void fetch(`/api/plugins/params?name=${encodeURIComponent(name)}`)
      .then((r) => (r.ok ? r.json() : { params: [] }))
      .then((got: { params?: { id: string; label: string; min: number; max: number; default: number; unit?: string }[] }) => {
        const rows = (got.params ?? []).filter((p) => /^p\d+$/.test(p.id) && Number.isFinite(p.min) && Number.isFinite(p.max) && p.max > p.min);
        pluginParams.set(name, { params: rows.map((p) => [p.id, p.label, p.min, p.max, p.unit ?? ""] as Param), init: Object.fromEntries(rows.map((p) => [p.id, Number.isFinite(p.default) ? p.default : p.min])) });
        render();
      })
      .catch(() => undefined)
      .finally(() => fetching.delete(name));
  };
  const card = (f: TrackFx, i: number) => {
    if (f.kind === "plugin" && wantsKnobs(f.name)) loadParams(f.name);
    const k = kindOf(f);
    if (!k) return "";
    const v = valuesOf(f);
    const knobs = k.params.map((p) => knobHtml("fx", i, k, p, Number(v[p[0]] ?? k.init[p[0]] ?? p[2]))).join("");
    const gr = f.kind === "processor" && PROCESSOR_BY_ID.get(f.id)?.category === "Dynamics" ? `<span class="fw-fx-gr" data-i="${i}" title="Gain reduction as it plays">GR 0.0 dB</span>` : "";
    const edit = f.kind === "plugin" && plugins.get(f.name)?.editor ? editButton("fx", i, editing.has(f.name)) : "";
    if (f.kind === "rack") return shell("fx", i, k, knobs + rackBody(f, i), "", `<button type="button" class="fw-fx-bypass" data-g="fx" data-i="${i}" aria-pressed="${!f.bypass}" aria-label="${k.label.replace(/"/g, "&quot;")} · On" title="On or bypassed">${POWER}</button><button type="button" class="fw-fx-remove" data-g="fx" data-i="${i}" aria-label="Remove: ${k.label.replace(/"/g, "&quot;")}" title="Remove">${CROSS}</button>`);
    return shell("fx", i, k, knobs, gr, `${edit}<button type="button" class="fw-fx-bypass" data-g="fx" data-i="${i}" aria-pressed="${!f.bypass}" aria-label="${k.label} · On" title="On or bypassed">${POWER}</button><button type="button" class="fw-fx-remove" data-g="fx" data-i="${i}" aria-label="Remove: ${k.label}" title="Remove">${CROSS}</button>`);
  };
  // v2.42.0: a rack's chains, each a row: its name, Mute, its level and pan, its devices (small cards with their
  // knobs) and a menu that adds one to it; under them Add chain and Save as group
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const rackDev = (x: TrackFx, i: number, c: number, j: number) => {
    const k = kindOf(x);
    if (!k) return "";
    const v = valuesOf(x);
    const at = ` data-c="${c}" data-j="${j}"`;
    const knobs = k.params.slice(0, 3).map((p) => knobHtml("rx", i, k, p, Number(v[p[0]] ?? k.init[p[0]] ?? p[2]), at)).join("");
    return `<div class="fw-rack-dev" data-i="${i}"${at}><div class="fw-rack-dev-top"><span class="fw-rack-dev-name"${x.kind === "plugin" ? ' translate="no"' : ""}>${esc(k.label)}</span><button type="button" class="fw-rack-bypass" data-i="${i}"${at} aria-pressed="${!x.bypass}" aria-label="${esc(k.label)} · On" title="On or bypassed">${POWER}</button><button type="button" class="fw-rack-remove" data-i="${i}"${at} aria-label="Remove: ${esc(k.label)}" title="Remove">${CROSS}</button></div><div class="fw-rack-dev-knobs">${knobs}</div></div>`;
  };
  const rackBody = (f: Extract<TrackFx, { kind: "rack" }>, i: number) => {
    const chains = f.chains
      .map((ch, c) => {
        const at = ` data-c="${c}"`;
        const knobs = CHAIN_PARAMS.map((p) => knobHtml("rc", i, CHAIN_KIND, p, Number(ch[p[0] as "gainDb" | "pan"]), at)).join("");
        return `<div class="fw-rack-chain" data-i="${i}"${at}><div class="fw-rack-chain-head"><span class="fw-rack-chain-name">${esc(ch.name)}</span><span class="fw-rack-chain-tools"><button type="button" class="fw-rack-mute" data-i="${i}"${at} aria-pressed="${!!ch.mute}" title="Mute this chain">Mute</button><button type="button" class="fw-rack-del-chain" data-i="${i}"${at} aria-label="Remove ${esc(ch.name)}" title="Remove this chain">${CROSS}</button></span></div><div class="fw-rack-chain-knobs">${knobs}</div><div class="fw-rack-devs">${ch.fx.map((x, j) => rackDev(x, i, c, j)).join("")}<select class="fw-rack-add" data-i="${i}"${at} aria-label="Add a device to ${esc(ch.name)}">${rackOptions()}</select></div></div>`;
      })
      .join("");
    return `<div class="fw-rack">${chains}<div class="fw-rack-foot"><button type="button" class="fw-ibtn fw-rack-add-chain" data-i="${i}"${f.chains.length >= 8 ? " disabled" : ""}>Add chain</button><button type="button" class="fw-ibtn fw-rack-save" data-i="${i}">Save as group</button></div></div>`;
  };
  // what a chain can hold: every audio effect, studio processor and plug-in effect, never another rack
  const rackOptions = () =>
    `<option value="">Add to this chain...</option>` +
    `<optgroup label="Audio effects">${Object.entries(KINDS).map(([kind, k]) => `<option value="fx:${kind}">${k.label}</option>`).join("")}</optgroup>` +
    `<optgroup label="Studio processors">${PROCESSORS.map((p) => `<option value="proc:${p.id}">${p.name}</option>`).join("")}</optgroup>` +
    (plugins.size ? `<optgroup label="Plug-in effects">${[...plugins].map(([id, p]) => `<option value="plug:${esc(id)}" translate="no">${esc(p.name)} (${p.format.toUpperCase()})</option>`).join("")}</optgroup>` : "");
  const midiCard = (f: MidiFx, i: number) => {
    const k = MIDI_KINDS[f.kind];
    const v = midiValues(f);
    return shell("mfx", i, k, k.params.map((p) => knobHtml("mfx", i, k, p, Number(v[p[0]] ?? k.init[p[0]]))).join(""), "", `<button type="button" class="fw-fx-remove" data-g="mfx" data-i="${i}" aria-label="Remove: ${k.label}" title="Remove">${CROSS}</button>`);
  };
  // the instrument: a built-in kind's knobs, a plug-in's Edit, or the session synth (its sound set in the Synth tab)
  const instCard = (t: Track) => {
    const inst = t.instrument;
    const options = [`<option value="synth">Built-in synth</option>`, ...(["subtractive", "drums", "fm", "wavetable"] as InstrumentKind[]).map((kind) => `<option value="${kind}">${INSTRUMENT_NAMES[kind]}</option>`), ...(inst?.kind === "sampler" ? [`<option value="sampler">Sampler</option>`] : []), ...(inst?.kind === "external" ? [`<option value="external">External MIDI</option>`] : []), ...[...instrumentList].map(([id, p]) => `<option value="${id.replace(/"/g, "&quot;")}" translate="no">${p.name.replace(/</g, "&lt;")} (${p.format.toUpperCase()})</option>`)];
    const value = !inst ? "synth" : inst.kind === "plugin" ? inst.id : inst.kind;
    const pick = `<select class="fw-dev-inst-pick" aria-label="Instrument">${options.join("")}</select>`;
    if (inst && isInstrumentKind(inst.kind)) {
      const k = instrumentKind(inst.kind);
      const vals = instrumentValues(inst.kind, (inst as { values?: Record<string, number> }).values);
      return { html: shell("inst", 0, { ...k, label: k.label, sub: "Instrument" }, pick + k.params.map((p, j) => knobHtml("inst", 0, k, p, vals[j])).join(""), "", ""), value };
    }
    const label = !inst ? "Built-in synth" : inst.kind === "plugin" ? inst.name : inst.kind === "sampler" ? inst.name || "Sampler" : "External MIDI";
    const note = !inst ? `<span class="fw-dev-note">Its sound is set in the Synth tab</span>` : "";
    const edit = inst?.kind === "plugin" && instrumentList.get(inst.id)?.editor ? editButton("inst", 0, editing.has(inst.id)) : "";
    return { html: shell("inst", 0, { label, sub: "Instrument", params: [], init: {} }, pick + note, "", edit), value };
  };
  // the add menu: the audio effects, the studio processors, the plug-in effects installed, and for a note track the MIDI effects
  const plugins = new Map<string, { name: string; format: string; editor: boolean }>();
  const instrumentList = new Map<string, { name: string; format: string; editor: boolean }>();
  let addSig = "";
  // v2.42.0: the saved device groups (the engine's device-groups.json), offered in the add menu
  let groups: DeviceGroup[] = [];
  const fillAdd = (noteTrack: boolean) => {
    const sig = `${noteTrack}|${plugins.size}|${groups.map((g) => g.name).join("/")}`;
    if (sig === addSig) return;
    addSig = sig;
    const group = (label: string, items: string) => (items ? `<optgroup label="${label}">${items}</optgroup>` : "");
    addPick.innerHTML =
      `<option value="">Add a device...</option>` +
      (noteTrack ? group("MIDI effects", (Object.keys(MIDI_KINDS) as MidiFx["kind"][]).map((kind) => `<option value="mfx:${kind}">${MIDI_KINDS[kind].label}</option>`).join("")) : "") +
      group("Racks", `<option value="rack:new">Rack of parallel chains</option>`) +
      group("Saved groups", groups.map((g, n) => `<option value="group:${n}">${esc(g.name)} (${g.fx.length === 1 ? "1 device" : `${g.fx.length} devices`})</option>`).join("")) +
      group("Audio effects", Object.entries(KINDS).map(([kind, k]) => `<option value="fx:${kind}">${k.label}</option>`).join("")) +
      group("Studio processors", PROCESSORS.map((p) => `<option value="proc:${p.id}">${p.name}</option>`).join("")) +
      group("Plug-in effects", [...plugins].map(([id, p]) => `<option value="plug:${id.replace(/"/g, "&quot;")}" translate="no">${p.name.replace(/</g, "&lt;")} (${p.format.toUpperCase()})</option>`).join(""));
  };
  void loadDeviceGroups()
    .then((list) => {
      groups = list;
      addSig = "";
      render();
    })
    .catch(() => undefined);
  void fetch("/api/plugins")
    .then((r) => (r.ok ? r.json() : { plugins: [] }))
    .then((got: { plugins?: { format: string; path: string; name: string; instrument?: boolean; editor?: boolean; error?: string }[] }) => {
      for (const p of got.plugins ?? []) if (!p.error && !p.instrument) plugins.set(`plugin:${p.format}:${p.path}`, { name: p.name, format: p.format, editor: p.format === "clap" || p.format === "vst3" || !!p.editor });
      addSig = "";
      render();
    })
    .catch(() => undefined);
  void fetch("/api/midi/instruments")
    .then((r) => (r.ok ? r.json() : []))
    .then((list: { id: string; name: string; format?: string; editor?: boolean }[]) => {
      for (const p of list) instrumentList.set(p.id, { name: p.name, format: p.format ?? p.id.split(":")[1] ?? "clap", editor: !!p.editor });
      shape = "";
      render();
    })
    .catch(() => undefined);
  let shape = "";
  const render = () => {
    const doc = engine.get("document");
    const track = target();
    const fx = track?.fx ?? [];
    const notes = !!track && isNoteTrack(track);
    const midi = notes ? track?.midiFx ?? [] : [];
    const count = fx.length + midi.length + (notes ? 1 : 0);
    setText(title, track ? (count === 0 ? `${track.name}: no devices yet` : count === 1 ? `${track.name}: one device` : `${track.name}: ${count} devices`) : "Import a recording to give it effects");
    // the track picker: every track, by name
    const tracksSig = doc.tracks.map((t) => `${t.id}:${t.name}`).join("|");
    if (trackPick.dataset.sig !== tracksSig) {
      trackPick.dataset.sig = tracksSig;
      trackPick.innerHTML = doc.tracks.map((t) => `<option value="${t.id}">${t.name.replace(/</g, "&lt;")}</option>`).join("");
    }
    if (track && trackPick.value !== track.id && document.activeElement !== trackPick) trackPick.value = track.id;
    fillAdd(notes);
    const inst = notes && track ? instCard(track) : null;
    const next = `${track?.id ?? ""}|${inst?.value ?? ""}:${track?.instrument?.kind ?? ""}|${midi.map((f) => f.kind).join(",")}|${fx.map((f) => (f.kind === "processor" ? f.id : f.kind === "plugin" ? f.name : f.kind === "rack" ? `rack[${f.name}:${f.chains.map((c) => `${c.name}=${c.fx.map((x) => (x.kind === "processor" ? x.id : x.kind === "plugin" ? x.name : x.kind)).join("+")}`).join("/")}]` : f.kind)).join(",")}|${[...editing].join(",")}|${[...pluginParams.keys()].join(",")}`;
    if (next !== shape) {
      shape = next;
      row.innerHTML = track ? (inst?.html ?? "") + midi.map(midiCard).join("") + fx.map(card).join("") : "";
      const sel = row.querySelector<HTMLSelectElement>(".fw-dev-inst-pick");
      if (sel && inst) sel.value = inst.value;
      return;
    }
    const paintAt = (knob: HTMLElement | null, p: Param, value: number) => {
      if (!knob || knob.dataset.dragging || knob.getAttribute("aria-valuenow") === String(value)) return;
      knob.querySelector(".fw-knob-arc")?.setAttribute("d", arc(toT(value, p)));
      setText(knob.querySelector(".fw-knob-value"), shown(value, p));
      knob.setAttribute("aria-valuenow", String(value));
    };
    const paint = (g: string, i: number, k: Kind, v: Record<string, number> | number[]) =>
      k.params.forEach((p, j) => {
        const knob = row.querySelector<HTMLElement>(`.fw-knob[data-g="${g}"][data-i="${i}"][data-key="${p[0]}"]`);
        if (!knob || knob.dataset.dragging) return;
        const value = Array.isArray(v) ? v[j] : Number(v[p[0]] ?? k.init[p[0]] ?? p[2]);
        if (knob.getAttribute("aria-valuenow") === String(value)) return;
        knob.querySelector(".fw-knob-arc")?.setAttribute("d", arc(toT(value, p)));
        setText(knob.querySelector(".fw-knob-value"), shown(value, p));
        knob.setAttribute("aria-valuenow", String(value));
      });
    fx.forEach((f, i) => {
      const k = kindOf(f);
      if (!k) return;
      const b = row.querySelector(`.fw-fx-bypass[data-g="fx"][data-i="${i}"]`);
      if (b && b.getAttribute("aria-pressed") !== String(!f.bypass)) b.setAttribute("aria-pressed", String(!f.bypass));
      paint("fx", i, k, valuesOf(f));
      if (f.kind !== "rack") return;
      f.chains.forEach((ch, c) => {
        const m = row.querySelector(`.fw-rack-mute[data-i="${i}"][data-c="${c}"]`);
        if (m && m.getAttribute("aria-pressed") !== String(!!ch.mute)) m.setAttribute("aria-pressed", String(!!ch.mute));
        for (const p of CHAIN_PARAMS) paintAt(row.querySelector<HTMLElement>(`.fw-knob[data-g="rc"][data-i="${i}"][data-c="${c}"][data-key="${p[0]}"]`), p, ch[p[0] as "gainDb" | "pan"]);
        ch.fx.forEach((x, j) => {
          const xk = kindOf(x);
          if (!xk) return;
          const xb = row.querySelector(`.fw-rack-bypass[data-i="${i}"][data-c="${c}"][data-j="${j}"]`);
          if (xb && xb.getAttribute("aria-pressed") !== String(!x.bypass)) xb.setAttribute("aria-pressed", String(!x.bypass));
          const v = valuesOf(x);
          for (const p of xk.params.slice(0, 3)) paintAt(row.querySelector<HTMLElement>(`.fw-knob[data-g="rx"][data-i="${i}"][data-c="${c}"][data-j="${j}"][data-key="${p[0]}"]`), p, Number(v[p[0]] ?? xk.init[p[0]] ?? p[2]));
        });
      });
    });
    midi.forEach((f, i) => paint("mfx", i, MIDI_KINDS[f.kind], midiValues(f)));
    const ti = track?.instrument;
    if (ti && isInstrumentKind(ti.kind)) paint("inst", 0, instrumentKind(ti.kind), instrumentValues(ti.kind, (ti as { values?: Record<string, number> }).values));
  };
  player.onReductions((byInsert) => {
    if (chain.hidden || !row.querySelector(".fw-fx-gr")) return;
    const track = target();
    for (const el of row.querySelectorAll<HTMLElement>(".fw-fx-gr")) {
      const db = (track && byInsert.get(`${track.id}:${el.dataset.i}`)) || 0;
      setText(el, `GR ${db >= 0.05 ? "-" : ""}${db.toFixed(1)} dB`);
    }
  });
  const setFx = (fn: (list: TrackFx[]) => TrackFx[]) => {
    const track = target();
    if (track) engine.dispatch({ type: "set-track-fx", trackId: track.id, fx: fn([...(track.fx ?? [])]) });
  };
  // v2.42.0: one rack's chains changed, or one of them, each as one undo step
  const setRack = (i: number, fn: (chains: RackChain[]) => RackChain[]) => setFx((list) => list.map((f, j) => (j === i && f.kind === "rack" ? { ...f, chains: fn([...f.chains]) } : f)));
  const setChain = (i: number, c: number, fn: (chain: RackChain) => RackChain) => setRack(i, (chains) => chains.map((ch, k) => (k === c ? fn(ch) : ch)));
  // a device from an add menu's value: an audio effect, a studio processor or an installed plug-in effect
  const deviceFor = (v: string): TrackFx | null => {
    const [group, ...rest] = v.split(":");
    const id = rest.join(":");
    if (group === "fx" && KINDS[id]) return { kind: id, ...KINDS[id].init } as unknown as TrackFx;
    if (group === "proc") {
      const info = PROCESSOR_BY_ID.get(id);
      return info ? { kind: "processor", id: info.id, values: processorValues(info, undefined) } : null;
    }
    if (group === "plug" && plugins.has(id)) {
      const p = plugins.get(id);
      return { kind: "plugin", name: id, label: p ? `${p.name} (${p.format.toUpperCase()})` : id };
    }
    return null;
  };
  const storeGroups = async (next: DeviceGroup[], said: string) => {
    try {
      groups = await saveDeviceGroups(next);
      addSig = "";
      render();
      setText(notice, said);
    } catch (err) {
      setText(notice, `The group could not be saved: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const saveGroup = (fx: TrackFx[], suggested: string) => {
    if (!fx.length) {
      setText(notice, "There are no audio effects to save as a group");
      return;
    }
    const name = window.prompt("Name this group of devices", suggested)?.trim().slice(0, 60);
    if (!name) return;
    void storeGroups([...groups.filter((g) => g.name !== name), { name, fx }], "Saved the group: pick it under Saved groups to add it to any track");
  };
  // a note track's sound changes with its instrument and its MIDI effects: its note clips are played again
  const replay = (trackId: string, done: string) => {
    const clips = (engine.get("document").tracks.find((t) => t.id === trackId)?.clips ?? []).filter((c) => c.notes?.length);
    if (!clips.length) return;
    void (async () => {
      for (const c of clips) await renderNotes(engine, trackId, c.id, c.notes ?? []).catch((err) => console.warn("formwav devices:", err instanceof Error ? err.message : String(err)));
      setText(notice, done);
    })();
  };
  const setMidi = (fn: (list: MidiFx[]) => MidiFx[]) => {
    const track = target();
    if (!track) return;
    engine.dispatch({ type: "set-track-midi-fx", trackId: track.id, midiFx: fn([...(track.midiFx ?? [])]) });
    replay(track.id, "MIDI effects applied to the track's notes");
  };
  const setInstrument = (instrument: Instrument | null) => {
    const track = target();
    if (!track) return;
    engine.dispatch({ type: "set-track-instrument", trackId: track.id, instrument });
    replay(track.id, "The track's notes play through its instrument");
  };
  const paramOf = (knob: HTMLElement): Param | undefined => {
    const t = target();
    const i = Number(knob.dataset.i);
    const g = knob.dataset.g;
    if (g === "rc") return CHAIN_PARAMS.find((p) => p[0] === knob.dataset.key);
    if (g === "rx") {
      const r = t?.fx?.[i];
      const x = r?.kind === "rack" ? r.chains[Number(knob.dataset.c)]?.fx[Number(knob.dataset.j)] : undefined;
      return x ? kindOf(x)?.params.find((p) => p[0] === knob.dataset.key) : undefined;
    }
    const k = g === "mfx" ? (t?.midiFx?.[i] ? MIDI_KINDS[t.midiFx[i].kind] : undefined) : g === "inst" ? (t?.instrument && isInstrumentKind(t.instrument.kind) ? instrumentKind(t.instrument.kind) : undefined) : t?.fx?.[i] ? kindOf(t.fx[i]) : undefined;
    return k?.params.find((p) => p[0] === knob.dataset.key);
  };
  const commit = (knob: HTMLElement, value: number) => {
    const i = Number(knob.dataset.i);
    const key = knob.dataset.key ?? "";
    const g = knob.dataset.g;
    if (g === "mfx") return setMidi((list) => list.map((f, j) => (j === i ? midiWith(f, key, value) : f)));
    if (g === "rc" || g === "rx") {
      const c = Number(knob.dataset.c);
      const at = Number(knob.dataset.j);
      return setChain(i, c, (ch) => (g === "rc" ? { ...ch, [key]: value } : { ...ch, fx: ch.fx.map((x, j) => (j !== at ? x : withValue(x, key, value))) }));
    }
    if (g === "inst") {
      const inst = target()?.instrument;
      if (inst && isInstrumentKind(inst.kind)) setInstrument({ kind: inst.kind, values: { ...(inst as { values?: Record<string, number> }).values, [key]: value } });
      return;
    }
    setFx((list) => list.map((f, j) => (j !== i ? f : withValue(f, key, value))));
  };
  // a plug-in's own window, opened by the engine; Done (or closing the window) keeps what was set as its state
  const openEditor = (id: string, state: string | undefined, keep: (state: string) => void, values?: Record<string, number>, bus?: number) => {
    if (editing.has(id)) {
      void fetch(`/api/plugins/edit/close?name=${encodeURIComponent(id)}`, { method: "POST" });
      return;
    }
    editing.add(id);
    render();
    if (notice) notice.title = "";
    setText(notice, "The plug-in is open in its own window: press Done or close the window to keep what you set");
    void fetch("/api/plugins/edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: id, ...(state ? { state } : {}), ...(values ? { values } : {}), ...(bus !== undefined ? { bus } : {}) }) })
      .then(async (r) => {
        const got = (await r.json().catch(() => ({}))) as { state?: string; detail?: unknown };
        if (!r.ok || typeof got.state !== "string") throw new Error(typeof got.detail === "string" ? got.detail : `the engine answered ${r.status}`);
        keep(got.state);
        setText(notice, "The plug-in keeps what was set in its window");
      })
      .catch((err) => {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn("formwav plug-in editor:", reason);
        if (plugins.has(id)) noEditor.add(id);
        setText(notice, plugins.has(id) ? "The plug-in's editor could not open here, so its parameters are shown as knobs" : "The plug-in's editor could not open here");
        // the reason names the user's file and the plug-in's own words: shown as the notice's tooltip, untranslated
        if (notice) notice.title = reason;
      })
      .finally(() => {
        editing.delete(id);
        render();
      });
  };
  row.addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    const rackBtn = el.closest<HTMLElement>(".fw-rack-bypass, .fw-rack-remove, .fw-rack-mute, .fw-rack-del-chain, .fw-rack-add-chain, .fw-rack-save");
    if (rackBtn) {
      const i = Number(rackBtn.dataset.i);
      const c = Number(rackBtn.dataset.c);
      const j = Number(rackBtn.dataset.j);
      const cls = rackBtn.classList;
      if (cls.contains("fw-rack-bypass")) return setChain(i, c, (ch) => ({ ...ch, fx: ch.fx.map((x, k) => (k === j ? { ...x, bypass: !x.bypass } : x)) }));
      if (cls.contains("fw-rack-remove")) return setChain(i, c, (ch) => ({ ...ch, fx: ch.fx.filter((_, k) => k !== j) }));
      if (cls.contains("fw-rack-mute")) return setChain(i, c, (ch) => ({ ...ch, mute: !ch.mute }));
      if (cls.contains("fw-rack-del-chain")) return setRack(i, (chains) => chains.filter((_, k) => k !== c));
      if (cls.contains("fw-rack-add-chain")) return setRack(i, (chains) => (chains.length >= 8 ? chains : [...chains, { name: `Chain ${chains.length + 1}`, gainDb: 0, pan: 0, fx: [] }]));
      const r = target()?.fx?.[i];
      if (cls.contains("fw-rack-save") && r?.kind === "rack") return saveGroup([r], r.name);
      return;
    }
    if (el.closest(".fw-dev-save")) return;
    const bypass = el.closest<HTMLElement>(".fw-fx-bypass");
    if (bypass) return setFx((list) => list.map((f, j) => (j === Number(bypass.dataset.i) ? { ...f, bypass: !f.bypass } : f)));
    const remove = el.closest<HTMLElement>(".fw-fx-remove");
    if (remove) return remove.dataset.g === "mfx" ? setMidi((list) => list.filter((_, j) => j !== Number(remove.dataset.i))) : setFx((list) => list.filter((_, j) => j !== Number(remove.dataset.i)));
    const edit = el.closest<HTMLElement>(".fw-dev-edit");
    const track = target();
    if (edit && track) {
      edit.blur();
      const trackId = track.id;
      if (edit.dataset.g === "inst" && track.instrument?.kind === "plugin") {
        const inst = track.instrument;
        return openEditor(inst.id, inst.state, (state) => {
          const now = engine.get("document").tracks.find((t) => t.id === trackId)?.instrument;
          if (now?.kind !== "plugin" || now.id !== inst.id || now.state === state) return;
          engine.dispatch({ type: "set-track-instrument", trackId, instrument: { ...now, state } });
          replay(trackId, "The track's notes play through its instrument");
        });
      }
      const f = track.fx?.[Number(edit.dataset.i)];
      if (f?.kind === "plugin") {
        const name = f.name;
        return openEditor(name, f.state, (state) => {
          const now = engine.get("document").tracks.find((t) => t.id === trackId);
          if (now) engine.dispatch({ type: "set-track-fx", trackId, fx: (now.fx ?? []).map((x) => (x.kind === "plugin" && x.name === name ? { ...x, state } : x)) });
        }, f.values, mixBusFor(`track:${trackId}`));
      }
    }
  });
  row.addEventListener("change", (e) => {
    const add = (e.target as HTMLElement).closest<HTMLSelectElement>(".fw-rack-add");
    if (add) {
      const made = deviceFor(add.value);
      add.value = "";
      if (made) setChain(Number(add.dataset.i), Number(add.dataset.c), (ch) => (ch.fx.length >= 16 ? ch : { ...ch, fx: [...ch.fx, made] }));
      return;
    }
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>(".fw-dev-inst-pick");
    const track = target();
    if (!sel || !track) return;
    const v = sel.value;
    const had = track.instrument;
    const plugin = instrumentList.get(v);
    if (v === "synth") setInstrument(null);
    else if (isInstrumentKind(v)) setInstrument({ kind: v, values: had?.kind === v ? (had as { values: Record<string, number> }).values : {} });
    else if (plugin) setInstrument({ kind: "plugin", id: v, name: plugin.name, ...(had?.kind === "plugin" && had.id === v && had.state ? { state: had.state } : {}) });
  });
  addPick.addEventListener("change", () => {
    const v = addPick.value;
    addPick.value = "";
    if (!v || !target()) return;
    const [group, ...rest] = v.split(":");
    const id = rest.join(":");
    if (group === "mfx" && id in MIDI_DEFAULT) setMidi((list) => [...list, { ...MIDI_DEFAULT[id as MidiFx["kind"]] }]);
    else if (group === "rack") setFx((list) => [...list, newRack()]);
    else if (group === "group" && groups[Number(id)]) {
      const g = groups[Number(id)];
      setFx((list) => [...list, ...cleanFx(g.fx)]);
      setText(notice, "Added the saved group");
    } else if (group === "fx" && KINDS[id]) setFx((list) => [...list, { kind: id, ...KINDS[id].init } as unknown as TrackFx]);
    else if (group === "proc") {
      const info = PROCESSOR_BY_ID.get(id);
      if (info) setFx((list) => [...list, { kind: "processor", id: info.id, values: processorValues(info, undefined) }]);
    } else if (group === "plug" && plugins.has(id)) {
      const p = plugins.get(id);
      setFx((list) => [...list, { kind: "plugin", name: id, label: p ? `${p.name} (${p.format.toUpperCase()})` : id }]);
    }
  });
  trackPick.addEventListener("change", () => {
    pinned = trackPick.value;
    render();
  });
  chain.querySelector(".fw-dev-save")?.addEventListener("click", () => {
    const track = target();
    if (track) saveGroup([...(track.fx ?? [])], `${track.name} devices`);
  });
  host.addEventListener("fw-track", (e) => {
    const id = (e as CustomEvent<string>).detail;
    if (typeof id === "string" && id && id !== pinned) {
      pinned = id;
      render();
    }
  });
  // a device dragged by its name onto another of its kind takes that place in the chain, one undo step
  let dragFrom: { g: string; i: number } | null = null;
  row.addEventListener("dragstart", (e) => {
    const top = (e.target as HTMLElement).closest<HTMLElement>(".fw-fx-top");
    const cardEl = top?.closest<HTMLElement>(".fw-fx-card");
    if (!top || !cardEl || cardEl.dataset.g === "inst") return;
    dragFrom = { g: cardEl.dataset.g ?? "", i: Number(cardEl.dataset.i) };
    e.dataTransfer?.setData("application/x-formwav-device", `${dragFrom.g}:${dragFrom.i}`);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  });
  row.addEventListener("dragover", (e) => {
    const over = (e.target as HTMLElement).closest<HTMLElement>(".fw-fx-card");
    if (!dragFrom || !over || over.dataset.g !== dragFrom.g) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  });
  row.addEventListener("drop", (e) => {
    const over = (e.target as HTMLElement).closest<HTMLElement>(".fw-fx-card");
    const from = dragFrom;
    dragFrom = null;
    if (!from || !over || over.dataset.g !== from.g) return;
    e.preventDefault();
    const to = Number(over.dataset.i);
    if (to === from.i) return;
    const move = <T,>(list: T[]) => {
      const next = [...list];
      const [item] = next.splice(from.i, 1);
      next.splice(to, 0, item);
      return next;
    };
    if (from.g === "mfx") setMidi(move);
    else setFx(move);
  });
  row.addEventListener("dragend", () => (dragFrom = null));
  row.addEventListener("pointerdown", (e) => {
    const knob = (e.target as HTMLElement).closest<HTMLElement>(".fw-knob");
    const p = knob ? paramOf(knob) : undefined;
    if (!knob || !p) return;
    e.preventDefault();
    knob.setPointerCapture(e.pointerId);
    knob.dataset.dragging = "1";
    const startY = e.clientY;
    const startT = toT(Number(knob.getAttribute("aria-valuenow")), p);
    let value = fromT(startT, p);
    const move = (ev: PointerEvent) => {
      value = fromT(startT + (startY - ev.clientY) / 160, p);
      knob.querySelector(".fw-knob-arc")?.setAttribute("d", arc(toT(value, p)));
      setText(knob.querySelector(".fw-knob-value"), shown(value, p));
    };
    const up = () => {
      knob.removeEventListener("pointermove", move);
      knob.removeEventListener("pointerup", up);
      knob.removeEventListener("pointercancel", up);
      delete knob.dataset.dragging;
      commit(knob, Number(value.toPrecision(4)));
    };
    knob.addEventListener("pointermove", move);
    knob.addEventListener("pointerup", up);
    knob.addEventListener("pointercancel", up);
  });
  row.addEventListener("keydown", (e) => {
    const knob = (e.target as HTMLElement).closest<HTMLElement>(".fw-knob");
    const p = knob ? paramOf(knob) : undefined;
    if (!knob || !p) return;
    const step = e.key === "ArrowUp" || e.key === "ArrowRight" ? 0.02 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -0.02 : 0;
    if (!step) return;
    e.preventDefault();
    const now = Number(knob.getAttribute("aria-valuenow"));
    commit(knob, p[6] ? Math.min(p[3], Math.max(p[2], Math.round(now) + Math.sign(step))) : Number(fromT(toT(now, p) + step, p).toPrecision(4)));
  });
  engine.subscribe("document", render);
  host.addEventListener("fw-selection", render);
  host.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest(".fw-clip")) window.setTimeout(render, 0);
  });
  render();

  // Synth and Pads: a held key or pad sounds until it is let go; the touchpad's note follows the pointer
  const hold = (root: HTMLElement, selector: string) => {
    root.addEventListener("pointerdown", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>(selector);
      if (!b) return;
      const pitch = Number(b.dataset.pitch);
      b.setPointerCapture(e.pointerId);
      b.setAttribute("aria-pressed", "true");
      void player.liveNote(pitch, 100);
      const end = () => {
        b.removeEventListener("pointerup", end);
        b.removeEventListener("pointercancel", end);
        b.setAttribute("aria-pressed", "false");
        void player.liveNote(pitch, 0);
      };
      b.addEventListener("pointerup", end);
      b.addEventListener("pointercancel", end);
    });
  };
  hold(synth, ".fw-key");
  hold(pads, ".fw-pad");

  // Synth: the session's built-in synth (the live instrument and every note track without an instrument of its own).
  // A drag is heard at once through the live instrument; letting go commits the patch with the note clips it renders,
  // one undo step
  const presetPick = synth.querySelector<HTMLSelectElement>(".fw-synth-preset") as HTMLSelectElement;
  const currentSynth = () => cleanSynth(engine.get("document").synth ?? DEFAULT_SYNTH);
  const paintSynth = (p: SynthPatch) => {
    const name = SYNTH_PRESETS.some((x) => x.name === p.name) ? p.name : "Custom";
    if (presetPick.value !== name) presetPick.value = name;
    for (const b of synth.querySelectorAll<HTMLElement>("[data-wave]")) {
      const on = String(b.dataset.wave === p.wave);
      if (b.getAttribute("aria-pressed") !== on) b.setAttribute("aria-pressed", on);
    }
    for (const sp of SYNTH_PARAMS) {
      const knob = synth.querySelector<HTMLElement>(`[data-synth-key="${sp.key}"]`);
      if (!knob || knob.dataset.dragging) continue;
      const v = p[sp.key];
      knob.querySelector(".fw-knob-arc")?.setAttribute("d", arc(synthT(sp, v)));
      setText(knob.querySelector(".fw-knob-value"), synthFmt(sp, v));
      knob.setAttribute("aria-valuenow", synthT(sp, v).toFixed(3));
      knob.setAttribute("aria-valuetext", synthFmt(sp, v));
    }
  };
  // v2.41.0: the built-in synth's tracks play as MIDI, so the new sound is heard at once in their clips, one undo
  // step; each clip is marked stale and its bounce follows
  const commitSynth = async (change: Partial<SynthPatch>) => {
    const next = cleanSynth({ ...currentSynth(), ...change });
    const doc = engine.get("document");
    const clips = doc.tracks.filter((t) => !t.instrument).flatMap((t) => t.clips.filter((c) => c.notes?.length).map((c) => ({ t, c })));
    void player.setLivePatch(next);
    engine.dispatch({ type: "set-synth", patch: next });
    if (!clips.length) return;
    for (const { t, c } of clips) engine.dispatchQuiet({ type: "set-clip-notes", trackId: t.id, clipId: c.id, notes: c.notes ?? [] });
    scheduleBounce(engine);
  };
  presetPick.addEventListener("change", () => {
    const preset = SYNTH_PRESETS.find((p) => p.name === presetPick.value);
    if (preset) void commitSynth(preset);
  });
  synth.querySelector(".fw-wave-seg")?.addEventListener("click", (e) => {
    const wave = (e.target as HTMLElement).closest<HTMLElement>("[data-wave]")?.dataset.wave as SynthPatch["wave"] | undefined;
    if (wave && wave !== currentSynth().wave) void commitSynth({ wave, name: "Custom" });
  });
  const synthParamOf = (knob: HTMLElement) => SYNTH_PARAMS.find((p) => p.key === knob.dataset.synthKey);
  synth.addEventListener("pointerdown", (e) => {
    const knob = (e.target as HTMLElement).closest<HTMLElement>("[data-synth-key]");
    const sp = knob ? synthParamOf(knob) : undefined;
    if (!knob || !sp) return;
    e.preventDefault();
    knob.setPointerCapture(e.pointerId);
    knob.dataset.dragging = "1";
    const startY = e.clientY;
    const startT = synthT(sp, currentSynth()[sp.key]);
    let draft: SynthPatch = currentSynth();
    const move = (ev: PointerEvent) => {
      const v = synthV(sp, startT + (startY - ev.clientY) / 160);
      draft = { ...currentSynth(), [sp.key]: v, name: "Custom" };
      knob.querySelector(".fw-knob-arc")?.setAttribute("d", arc(synthT(sp, v)));
      setText(knob.querySelector(".fw-knob-value"), synthFmt(sp, v));
      void player.setLivePatch(draft);
    };
    const up = () => {
      knob.removeEventListener("pointermove", move);
      knob.removeEventListener("pointerup", up);
      knob.removeEventListener("pointercancel", up);
      delete knob.dataset.dragging;
      if (draft[sp.key] !== currentSynth()[sp.key]) void commitSynth({ [sp.key]: Number(draft[sp.key].toPrecision(4)), name: "Custom" });
    };
    knob.addEventListener("pointermove", move);
    knob.addEventListener("pointerup", up);
    knob.addEventListener("pointercancel", up);
  });
  synth.addEventListener("keydown", (e) => {
    const knob = (e.target as HTMLElement).closest<HTMLElement>("[data-synth-key]");
    const sp = knob ? synthParamOf(knob) : undefined;
    if (!knob || !sp) return;
    const step = e.key === "ArrowUp" || e.key === "ArrowRight" ? 0.02 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -0.02 : 0;
    if (!step) return;
    e.preventDefault();
    void commitSynth({ [sp.key]: Number(synthV(sp, synthT(sp, currentSynth()[sp.key]) + step).toPrecision(4)), name: "Custom" });
  });
  engine.subscribe("document", () => paintSynth(currentSynth()));
  paintSynth(currentSynth());
  const touch = pads.querySelector<HTMLElement>(".fw-touch") as HTMLElement;
  const dot = pads.querySelector<HTMLElement>(".fw-touch-dot") as HTMLElement;
  let sounding: number | null = null;
  const at = (e: PointerEvent) => {
    const r = touch.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height));
    dot.style.left = `${(x * 100).toFixed(2)}%`;
    dot.style.top = `${((1 - y) * 100).toFixed(2)}%`;
    const step = Math.min(14, Math.floor(x * 15));
    return { pitch: 48 + Math.floor(step / 5) * 12 + PENTA[step % 5], velocity: Math.round(40 + y * 87) };
  };
  touch.addEventListener("pointerdown", (e) => {
    touch.setPointerCapture(e.pointerId);
    touch.setAttribute("aria-pressed", "true");
    const n = at(e);
    sounding = n.pitch;
    void player.liveNote(n.pitch, n.velocity);
  });
  touch.addEventListener("pointermove", (e) => {
    if (sounding === null) return;
    const n = at(e);
    if (n.pitch === sounding) return;
    void player.liveNote(sounding, 0);
    sounding = n.pitch;
    void player.liveNote(n.pitch, n.velocity);
  });
  const release = () => {
    if (sounding !== null) void player.liveNote(sounding, 0);
    sounding = null;
    touch.setAttribute("aria-pressed", "false");
  };
  touch.addEventListener("pointerup", release);
  touch.addEventListener("pointercancel", release);
}
