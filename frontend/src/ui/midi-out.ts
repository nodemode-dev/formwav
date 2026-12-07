import { applyMidiFx } from "../audio/notes";
import type { Engine } from "../engine";
import type { SessionDoc, Track } from "../engine/document";
import { applySustain } from "../engine/midi";
import { PPQ, sampleToTick, tempoMap, tickToSample } from "../engine/tempo";
import { clearMidi, sendMidi } from "./midi-ports";

/**
 * P2: MIDI out. A note track whose instrument is External MIDI sends its clips' notes and controllers (after its MIDI
 * effects, the sustain pedal holding note ends as it does for a render) to its device on its channel while the
 * transport plays, as the track's mute and solo allow; and the session's clock (24 ticks a quarter note at the tempo
 * map's tempo, with start, continue, stop and song position) goes to the device Settings > MIDI names. Events are sent
 * up to LOOKAHEAD_MS ahead with their time, from a timer every TICK_MS; a stop, a seek or a loop jump sends note-offs
 * for what is sounding and drops what was sent ahead.
 */

export const CLOCK_KEY = "formwav.midiClock";
const LOOKAHEAD_MS = 150;
const TICK_MS = 25;
const CLOCK_TICKS = PPQ / 24;

export type ClockSettings = { out: string; follow: string };

export function clockSettings(): ClockSettings {
  try {
    const s = JSON.parse(localStorage.getItem(CLOCK_KEY) ?? "null") as Partial<ClockSettings> | null;
    return { out: typeof s?.out === "string" ? s.out : "", follow: typeof s?.follow === "string" ? s.follow : "" };
  } catch {
    return { out: "", follow: "" };
  }
}

export function setClockSettings(s: ClockSettings): void {
  try {
    localStorage.setItem(CLOCK_KEY, JSON.stringify(s));
  } catch {
    // storage refused: the choice lasts until the page reloads
  }
  document.dispatchEvent(new CustomEvent("fw-midi-clock-settings"));
}

export type MidiEvent = { at: number; bytes: number[] };

/** The events an External MIDI track sends, in session samples, sorted (at one time, note-offs before note-ons). */
export function trackMidiEvents(doc: SessionDoc, track: Track): MidiEvent[] {
  const inst = track.instrument;
  if (inst?.kind !== "external") return [];
  const ch = inst.channel & 15;
  const out: MidiEvent[] = [];
  for (const c of track.clips) {
    if (!c.notes?.length && !c.controllers?.length) continue;
    const rate = doc.media[c.mediaId]?.sampleRate ?? doc.sampleRate;
    const ratio = doc.sampleRate / rate;
    const from = c.sourceIn;
    const to = c.sourceIn + c.length / ratio;
    const place = (at: number) => Math.round(c.start + (at - from) * ratio);
    for (const n of applyMidiFx(applySustain(c.notes ?? [], c.controllers), track.midiFx, rate, doc.tempo?.bpm ?? 120)) {
      if (n.at + n.length <= from || n.at >= to) continue;
      out.push({ at: place(Math.max(n.at, from)), bytes: [0x90 | ch, n.pitch & 127, Math.max(1, n.velocity & 127)] });
      out.push({ at: place(Math.min(n.at + n.length, to)), bytes: [0x80 | ch, n.pitch & 127, 0] });
    }
    for (const e of c.controllers ?? []) {
      if (e.at < from || e.at >= to) continue;
      if (e.kind === "cc") out.push({ at: place(e.at), bytes: [0xb0 | ch, e.number & 127, e.value & 127] });
      else if (e.kind === "bend") {
        const v = Math.max(0, Math.min(16383, e.value + 8192));
        out.push({ at: place(e.at), bytes: [0xe0 | ch, v & 127, (v >> 7) & 127] });
      } else if (e.kind === "program") out.push({ at: place(e.at), bytes: [0xc0 | ch, e.value & 127] });
      else if (e.kind === "pressure") out.push({ at: place(e.at), bytes: [0xd0 | ch, e.value & 127] });
    }
  }
  return out.sort((a, b) => a.at - b.at || Number((a.bytes[0] & 0xf0) !== 0x80) - Number((b.bytes[0] & 0xf0) !== 0x80));
}

export function mountMidiOut(engine: Engine): void {
  let last = { position: engine.get("transport").positionSamples, time: performance.now(), playing: false };
  let cursor = last.position;
  let timer = 0;
  let cache: { doc: SessionDoc | null; tracks: { device: string; trackId: string; events: MidiEvent[] }[] } = { doc: null, tracks: [] };
  const sounding = new Map<string, { device: string; bytes: number[] }>();
  const used = new Set<string>();

  const lists = (doc: SessionDoc) => {
    if (cache.doc !== doc) {
      cache = {
        doc,
        tracks: doc.tracks.filter((t) => t.instrument?.kind === "external").map((t) => ({ device: (t.instrument as { device: string }).device, trackId: t.id, events: trackMidiEvents(doc, t) })),
      };
    }
    return cache.tracks;
  };
  const timeOf = (sample: number) => last.time + ((sample - last.position) / Math.max(1, engine.get("transport").sampleRate)) * 1000;

  const panic = () => {
    for (const device of used) clearMidi(device);
    for (const { device, bytes } of sounding.values()) sendMidi(device, [0x80 | (bytes[0] & 15), bytes[1], 0]);
    sounding.clear();
  };

  const clockStart = (position: number) => {
    const out = clockSettings().out;
    if (!out) return;
    if (position <= 0) {
      sendMidi(out, [0xfa]);
      return;
    }
    const sixteenths = Math.max(0, Math.min(16383, Math.round(sampleToTick(tempoMap(engine.get("document")), position) / (PPQ / 4))));
    sendMidi(out, [0xf2, sixteenths & 127, (sixteenths >> 7) & 127]);
    sendMidi(out, [0xfb]);
  };

  const tick = () => {
    const t = engine.get("transport");
    if (!t.playing) return;
    const doc = engine.get("document");
    const rate = Math.max(1, t.sampleRate);
    const until = last.position + ((performance.now() + LOOKAHEAD_MS - last.time) / 1000) * rate;
    if (until <= cursor) return;
    const soloed = doc.tracks.some((x) => x.solo && !x.inactive);
    for (const list of lists(doc)) {
      const track = doc.tracks.find((x) => x.id === list.trackId);
      if (!track || track.inactive || track.mute || (soloed && !track.solo && !track.soloSafe)) continue;
      used.add(list.device);
      for (const e of list.events) {
        if (e.at < cursor) continue;
        if (e.at >= until) break;
        sendMidi(list.device, e.bytes, timeOf(e.at));
        const key = `${list.device}|${e.bytes[0] & 15}|${e.bytes[1]}`;
        if ((e.bytes[0] & 0xf0) === 0x90) sounding.set(key, { device: list.device, bytes: e.bytes });
        else if ((e.bytes[0] & 0xf0) === 0x80) sounding.delete(key);
      }
    }
    const clockOut = clockSettings().out;
    if (clockOut) {
      const map = tempoMap(doc);
      for (let k = Math.ceil(sampleToTick(map, cursor) / CLOCK_TICKS); ; k++) {
        const at = tickToSample(map, k * CLOCK_TICKS);
        if (at >= until) break;
        if (at >= cursor) sendMidi(clockOut, [0xf8], timeOf(at));
      }
    }
    cursor = until;
  };

  engine.subscribe("transport", (t) => {
    const now = performance.now();
    const expected = last.playing ? last.position + ((now - last.time) / 1000) * Math.max(1, t.sampleRate) : last.position;
    const started = t.playing && !last.playing;
    const stopped = !t.playing && last.playing;
    const jumped = t.playing && last.playing && Math.abs(t.positionSamples - expected) > 0.25 * Math.max(1, t.sampleRate);
    last = { position: t.positionSamples, time: now, playing: t.playing };
    if (started || jumped) {
      if (jumped) panic();
      cursor = t.positionSamples;
      clockStart(t.positionSamples);
      tick();
      window.clearInterval(timer);
      timer = window.setInterval(tick, TICK_MS);
    } else if (stopped) {
      window.clearInterval(timer);
      timer = 0;
      panic();
      const out = clockSettings().out;
      if (out) sendMidi(out, [0xfc]);
    }
  });
}
