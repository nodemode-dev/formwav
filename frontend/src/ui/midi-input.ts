import { applyMidiFx, instrumentBody } from "../audio/notes";
import type { Player } from "../audio/player";
import type { Engine } from "../engine";
import { cleanSynth, DEFAULT_SYNTH, type ControlEvent, type MediaRef, type MidiFx, type NoteEvent, type SessionDoc } from "../engine/document";
import { parseGrid } from "../engine/grid";
import { applySustain, arpCycle, arpPick, BEND_RANGE, stackChords, expressionOf, quantizeNotes, type QuantizeOptions } from "../engine/midi";
import { PPQ, tempoMap, tickToSample } from "../engine/tempo";
import { frameRate } from "../engine/timebase";
import { armedTrack, onArm } from "./arm";
import { takeController } from "./midi-learn";
import { clockSettings } from "./midi-out";
import { sendMidi } from "./midi-ports";

/** S7: the input quantize this browser keeps (the note editor's Quantize dialog sets it), or null when takes are kept
 *  as played. */
export const INPUT_QUANTIZE_KEY = "formwav.inputQuantize";
export function inputQuantize(): QuantizeOptions | null {
  try {
    const saved = JSON.parse(localStorage.getItem(INPUT_QUANTIZE_KEY) ?? "null") as { grid?: string; strength?: number; swing?: number; ends?: boolean } | null;
    const grid = parseGrid(saved?.grid);
    return saved && grid ? { grid, strength: Number(saved.strength ?? 1), swing: Number(saved.swing ?? 0), ends: Boolean(saved.ends) } : null;
  } catch {
    return null;
  }
}

/** The frames a second the session's timecode counts, for a grid of frames. */
export function fpsOf(doc: SessionDoc): number {
  const r = frameRate(doc.frameRate);
  return r.num / r.den;
}

const placing = new Set<unknown>();
export const midiTakeHeld = (): boolean => placing.size > 0;

/**
 * AU-37: live MIDI input. Every MIDI input the browser offers (Web MIDI; one plugged in later too) plays the live
 * instrument as its keys go down and up, the transport running or not: note-on starts a note, note-off (or note-on at
 * velocity 0, as MIDI has it) ends it, All Notes Off and All Sound Off end them all. While the transport records, the
 * notes are captured with their start and length, and when it stops they become one note clip, rendered by the
 * built-in instrument the live one matches, on the armed track (or a new one), as one undo step.
 */
export function mountMidiInput(engine: Engine, player: Player, notice?: (text: string) => void): void {
  // the transport's position between its reports (every few quanta): the last one, carried on by the clock
  let last = { position: engine.get("transport").positionSamples, time: performance.now(), playing: false };
  const now = () => {
    const t = engine.get("transport");
    return last.playing ? Math.round(last.position + ((performance.now() - last.time) / 1000) * t.sampleRate) : t.positionSamples;
  };
  type Take = { start: number; trackId: string | null; notes: NoteEvent[]; held: Map<number, { at: number; velocity: number }>; controllers: ControlEvent[] };
  let take: Take | null = null;
  engine.subscribe("transport", (t) => {
    last = { position: t.positionSamples, time: performance.now(), playing: t.playing };
    if (t.recording && !take) take = { start: t.positionSamples, trackId: armedTrack() ?? null, notes: [], held: new Map(), controllers: [] };
    else if (!t.recording && take) {
      const done = take;
      take = null;
      const end = t.positionSamples;
      for (const [pitch, h] of done.held) done.notes.push({ at: h.at - done.start, length: Math.max(1, end - h.at), pitch, velocity: h.velocity });
      placing.add(done);
      void commit(done).finally(() => placing.delete(done));
    }
  });

  const sounding = new Map<number, number>(); // PT-16: a held key to the pitch its MIDI effects sound
  const commit = async (done: Take) => {
    const doc = engine.get("document");
    const rate = doc.sampleRate;
    const played = done.notes.filter((n) => n.at >= 0).sort((a, b) => a.at - b.at || a.pitch - b.pitch);
    // S7: input quantize, when it is on, places the take's notes on the grid as they are kept
    const quantize = inputQuantize();
    const notes = quantize ? quantizeNotes(doc, played.map((n) => ({ ...n, at: n.at + done.start })), null, quantize, fpsOf(doc)).map((n) => ({ ...n, at: Math.max(0, n.at - done.start) })) : played;
    if (!notes.length) return;
    // PT-16: the take keeps the notes as played and sounds them through its track's MIDI effects, as any note clip
    // P1: and its pedal, bend and mod wheel as controllers, the pedal holding note ends before the effects
    const track = doc.tracks.find((t) => t.id === done.trackId);
    const controllers = done.controllers.filter((c) => c.at >= 0);
    const heard = applyMidiFx(applySustain(notes, controllers), track?.midiFx, rate, doc.tempo?.bpm ?? 120);
    try {
      // S14: the take sounds through its track's instrument, as the clip will whenever its notes change
      const res = await fetch("/api/midi/render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...instrumentBody(track?.instrument, doc.synth ?? DEFAULT_SYNTH), notes: heard.map((n) => ({ start: n.at / rate, length: n.length / rate, pitch: n.pitch, velocity: n.velocity })), rate, name: "MIDI take", ...expressionOf(controllers, rate) }) });
      const media = (await res.json().catch(() => ({}))) as Partial<MediaRef> & { detail?: unknown };
      if (!res.ok || !media.id) throw new Error(typeof media.detail === "string" ? media.detail : `the engine answered ${res.status}`);
      engine.dispatch({ type: "import-media", media: media as MediaRef, at: done.start, ...(done.trackId ? { trackId: done.trackId } : {}), notes, ...(controllers.length ? { controllers } : {}) });
      notice?.(`Recorded ${notes.length} MIDI note${notes.length === 1 ? "" : "s"} into a note clip`);
    } catch (err) {
      notice?.(`Could not keep the MIDI take: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // P1: the sustain pedal: keys let go while it is down keep sounding (pedalKept, their sounding pitch) until it comes up
  let pedal = false;
  const pedalKept = new Map<number, number>();
  const down = new Set<number>();
  // P1: the live arpeggiator on the armed track: the keys it holds (in the order they went down), its next step and timer
  const arp = { held: [] as { pitch: number; velocity: number }[], step: 0, timer: 0, next: 0, sounding: null as number | null, offTimer: 0 };
  const armedFx = () => engine.get("document").tracks.find((t) => t.id === armedTrack());
  // v2.39.0: an armed Sampler track's samples are loaded, and an armed plug-in instrument started in the engine, when
  // the track is armed or its instrument changes, so the first key played is heard on them
  let preloaded: unknown;
  const preload = () => {
    const inst = armedFx()?.instrument;
    if (inst === preloaded) return;
    preloaded = inst;
    if (inst?.kind === "sampler" || inst?.kind === "plugin") player.useLiveInstrument(inst);
  };
  engine.subscribe("document", preload);
  onArm(preload);
  const arpFx = () => armedFx()?.midiFx?.find((f): f is Extract<MidiFx, { kind: "arpeggio" }> => f.kind === "arpeggio");
  const liveFx = () => armedFx()?.midiFx?.filter((f) => f.kind === "transpose" || f.kind === "velocity" || f.kind === "chord");
  // issue #48: a Chord effect sounds a key's other chord notes beside it, let go with it
  const chordExtra = new Map<number, number[]>();
  // P2: what is played goes to the armed track's External MIDI device on its channel, else to the live instrument
  const external = () => {
    const i = armedFx()?.instrument;
    return i?.kind === "external" ? i : null;
  };
  const sound = (pitch: number, velocity: number) => {
    const ext = external();
    if (ext) sendMidi(ext.device, [(velocity > 0 ? 0x90 : 0x80) | (ext.channel & 15), pitch & 127, velocity & 127]);
    else void player.liveNote(pitch, velocity);
  };
  const thru = (data: Uint8Array): boolean => {
    const ext = external();
    if (ext) sendMidi(ext.device, [(data[0] & 0xf0) | (ext.channel & 15), ...[...data.slice(1, 3)].map((b) => b & 127)]);
    return ext !== null;
  };
  // P2: the transport follows the clock, start, continue, stop and song position of the device Settings > MIDI names
  const clockTicks: number[] = [];
  const follow = (data: Uint8Array, source: string) => {
    const s = clockSettings();
    if (!s.follow || source !== s.follow || s.follow === s.out) return;
    const b = data[0];
    if (b === 0xf8) {
      clockTicks.push(performance.now());
      if (clockTicks.length > 49) clockTicks.shift();
      if (clockTicks.length >= 25 && clockTicks.length % 12 === 1) {
        const bpm = 60000 / (((clockTicks[clockTicks.length - 1] - clockTicks[0]) / (clockTicks.length - 1)) * 24);
        document.dispatchEvent(new CustomEvent("fw-midi-clock-tempo", { detail: { bpm: Math.round(bpm * 10) / 10 } }));
      }
    } else if (b === 0xfa) {
      clockTicks.length = 0;
      player.seek(0);
      if (!engine.get("transport").playing) void player.play();
    } else if (b === 0xfb) {
      if (!engine.get("transport").playing) void player.play();
    } else if (b === 0xfc) {
      if (engine.get("transport").playing) player.stop();
    } else if (b === 0xf2 && data.length >= 3) {
      const sixteenths = (data[1] & 127) | ((data[2] & 127) << 7);
      player.seek(Math.round(tickToSample(tempoMap(engine.get("document")), sixteenths * (PPQ / 4))));
    }
  };
  const record = (c: Omit<ControlEvent, "at">) => {
    if (take) take.controllers.push({ ...c, at: now() - take.start });
  };
  const arpStop = () => {
    window.clearTimeout(arp.timer);
    window.clearTimeout(arp.offTimer);
    arp.timer = 0;
    arp.step = 0;
    if (arp.sounding !== null) sound(arp.sounding, 0);
    arp.sounding = null;
  };
  const arpTick = () => {
    const f = arpFx();
    if (!f || !arp.held.length) {
      arpStop();
      return;
    }
    const doc = engine.get("document");
    const stepMs = (60000 / Math.max(1, doc.tempo?.bpm ?? 120)) * f.beats;
    const keys = f.chord && f.chord !== "none" ? stackChords(arp.held.map((k) => ({ at: 0, length: 1, ...k })), f.chord).map((n) => ({ pitch: n.pitch, velocity: n.velocity })) : arp.held;
    const key = arpPick(arpCycle(keys, f.mode, f.octaves), f.mode, arp.step++);
    const heard = key ? applyMidiFx([{ at: 0, length: 1, pitch: key.pitch, velocity: key.velocity }], liveFx(), doc.sampleRate)[0] : undefined;
    if (heard) {
      window.clearTimeout(arp.offTimer);
      if (arp.sounding !== null) sound(arp.sounding, 0);
      arp.sounding = heard.pitch;
      player.useLiveInstrument(armedFx()?.instrument);
      sound(heard.pitch, heard.velocity);
      const p = heard.pitch;
      arp.offTimer = window.setTimeout(() => {
        if (arp.sounding === p) {
          sound(p, 0);
          arp.sounding = null;
        }
      }, (stepMs * f.gate) / 100);
    }
    arp.next += stepMs;
    arp.timer = window.setTimeout(arpTick, Math.max(0, arp.next - performance.now()));
  };
  const arpRelease = (pitch: number) => {
    arp.held = arp.held.filter((k) => k.pitch !== pitch);
    if (!arp.held.length) arpStop();
  };

  const onMessage = (data: Uint8Array, source = "") => {
    if (data.length >= 1 && data[0] >= 0xf0) {
      follow(data, source);
      return;
    }
    if (data.length < 2) return;
    const status = data[0] & 0xf0;
    const pitch = data[1] & 0x7f;
    const velocity = (data[2] ?? 0) & 0x7f;
    if (status === 0x90 && velocity > 0) {
      document.dispatchEvent(new CustomEvent("fw-midi-note", { detail: { pitch, velocity } }));
      down.add(pitch);
      if (take && !take.held.has(pitch)) take.held.set(pitch, { at: now(), velocity });
      // P1: a key played again while the pedal holds it starts afresh
      const kept = pedalKept.get(pitch);
      pedalKept.delete(pitch);
      if (kept !== undefined) sound(kept, 0);
      if (arpFx()) {
        // P1: the arpeggiator plays the held keys in turn, starting at once when the first goes down
        if (!arp.held.some((k) => k.pitch === pitch)) arp.held.push({ pitch, velocity });
        if (!arp.timer) {
          arp.next = performance.now();
          arpTick();
        }
        return;
      }
      // PT-16: heard through the armed track's MIDI effects (quantize, duration and delay do not apply to notes as they
      // are played)
      const doc = engine.get("document");
      const all = applyMidiFx([{ at: 0, length: 1, pitch, velocity }], liveFx(), doc.sampleRate);
      const heard = all[0];
      if (heard) {
        sounding.set(pitch, heard.pitch);
        player.useLiveInstrument(armedFx()?.instrument);
        sound(heard.pitch, heard.velocity);
        const extra = all.slice(1);
        if (extra.length) chordExtra.set(pitch, extra.map((n) => n.pitch));
        for (const n of extra) sound(n.pitch, n.velocity);
      }
    } else if (status === 0x80 || (status === 0x90 && velocity === 0)) {
      down.delete(pitch);
      const h = take?.held.get(pitch);
      if (take && h) {
        take.held.delete(pitch);
        take.notes.push({ at: h.at - take.start, length: Math.max(1, now() - h.at), pitch, velocity: h.velocity });
      }
      if (arp.held.some((k) => k.pitch === pitch)) {
        if (!pedal) arpRelease(pitch);
        return;
      }
      const was = sounding.get(pitch);
      sounding.delete(pitch);
      for (const p of chordExtra.get(pitch) ?? []) sound(p, 0);
      chordExtra.delete(pitch);
      if (was === undefined) return;
      if (pedal) pedalKept.set(pitch, was);
      else sound(was, 0);
    } else if (status === 0xb0 && (data[1] === 123 || data[1] === 120)) {
      arp.held = [];
      arpStop();
      pedalKept.clear();
      thru(data);
      player.liveAllOff();
    } else if (status === 0xb0 && takeController(engine, data[0] & 15, data[1] & 127, velocity)) {
      // P2: a controller being learned, or a learned one moving its target
      return;
    } else if (status === 0xb0 && data[1] === 64) {
      // P1: the sustain pedal, down at 64 and over
      record({ kind: "cc", number: 64, value: velocity });
      if (thru(data)) return;
      const now64 = velocity >= 64;
      if (now64 === pedal) return;
      pedal = now64;
      if (!pedal) {
        for (const [key, was] of pedalKept) if (!down.has(key)) sound(was, 0);
        pedalKept.clear();
        for (const k of [...arp.held]) if (!down.has(k.pitch)) arpRelease(k.pitch);
      }
    } else if (status === 0xb0 && data[1] === 1) {
      // P1: the mod wheel, heard as vibrato
      record({ kind: "cc", number: 1, value: velocity });
      if (!thru(data)) player.liveModulation(velocity / 127);
    } else if (status === 0xe0 && data.length >= 3) {
      // P1: the bend wheel, 14 bits from its two bytes, 8192 at rest, BEND_RANGE semitones at either end
      const bend = ((data[2] & 0x7f) << 7) + (data[1] & 0x7f) - 8192;
      record({ kind: "bend", number: 0, value: bend });
      if (!thru(data)) player.liveBend((bend / 8192) * BEND_RANGE);
    } else if (status === 0xb0 || status === 0xc0 || status === 0xd0) {
      // P2: any other controller, a program change or channel pressure goes through to an External MIDI device
      thru(data);
    }
  };

  const access = (navigator as Navigator & { requestMIDIAccess?: () => Promise<MIDIAccess> }).requestMIDIAccess;
  if (typeof access !== "function") {
    // AU-37: no Web MIDI here (the desktop app's WebKit): the engine reads the MIDI devices itself
    listenThroughEngine(onMessage, notice);
    return;
  }
  access
    .call(navigator)
    .then((midi) => {
      const hook = (input: MIDIInput) => {
        input.onmidimessage = (e) => {
          if (e.data) onMessage(e.data, input.name ?? "");
        };
      };
      midi.inputs.forEach(hook);
      midi.onstatechange = (e) => {
        const port = (e as MIDIConnectionEvent).port;
        if (port && port.type === "input" && port.state === "connected") hook(port as MIDIInput);
      };
    })
    .catch(() => {
      // MIDI refused or absent: nothing to listen to
    });
}

/** AU-37: MIDI through the engine, where the page has no Web MIDI (the desktop app's WebKit): the engine lists the
 *  devices it can read (CoreMIDI on macOS) and streams each one's messages as server-sent events, every message going
 *  to the same handler Web MIDI feeds. Devices are looked for again every 5 s, so a keyboard plugged in later is heard
 *  and one unplugged is let go. */
function listenThroughEngine(onMessage: (data: Uint8Array, source: string) => void, notice?: (text: string) => void): void {
  const open = new Map<string, EventSource>();
  let told = false; // the engine's reason for having no MIDI, told once rather than not at all
  const look = async () => {
    try {
      const res = await fetch("/api/midi/devices");
      if (!res.ok) return;
      const { devices, error } = (await res.json()) as { devices: string[]; error: string | null };
      if (!devices.length && error && !told) {
        told = true;
        notice?.(`MIDI: ${error}`);
      }
      for (const name of devices) {
        if (open.has(name)) continue;
        const source = new EventSource(`/api/midi/stream?device=${encodeURIComponent(name)}`);
        source.onmessage = (e) => {
          try {
            const m = JSON.parse(e.data) as { data: number[] };
            if (Array.isArray(m.data) && m.data.length) onMessage(new Uint8Array(m.data), name);
          } catch {
            // not a message
          }
        };
        source.onerror = () => {
          if (source.readyState === EventSource.CLOSED) open.delete(name); // looked for again on the next round
        };
        open.set(name, source);
        notice?.(`MIDI: listening to ${name}`);
      }
      for (const [name, source] of open) {
        if (!devices.includes(name)) {
          source.close();
          open.delete(name);
        }
      }
    } catch {
      // the engine not reachable: nothing to listen to this round
    }
  };
  void look();
  window.setInterval(() => void look(), 5000);
}
