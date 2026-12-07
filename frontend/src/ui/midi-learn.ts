import { renderNotes } from "../audio/notes";
import type { Engine } from "../engine";
import type { Command, MidiMapping } from "../engine/document";
import { INSTRUMENT_PARAMS, isInstrumentKind } from "../engine/instruments";

/**
 * P2: MIDI learn. Settings > MIDI asks for the next controller moved (`learnNext`); after that, a mapped controller
 * moves its target instead of doing what it does unmapped (a mapped 64 is not the sustain pedal). A fader, pan or synth
 * value follows the controller across its range; a mute or solo is on at 64 and over. The movements of one controller
 * are one undo step (Engine.dispatchMerged). A synth value changes what is played live at once, and the track's note
 * clips render again a moment after the controller stops.
 */

let waiting: ((channel: number, controller: number) => void) | null = null;

/** Hands the next controller moved (its channel and number) to `then`, once; null stops waiting. */
export function learnNext(then: ((channel: number, controller: number) => void) | null): void {
  waiting = then;
}

export function isLearning(): boolean {
  return waiting !== null;
}

const renderTimers = new Map<string, number>();

/** A controller message: taken by learning, or applied to its mapping. Returns whether it was used. */
export function takeController(engine: Engine, channel: number, controller: number, value: number): boolean {
  if (waiting) {
    const then = waiting;
    waiting = null;
    then(channel, controller);
    return true;
  }
  const doc = engine.get("document");
  const m: MidiMapping | undefined = doc.midiMap?.find((x) => x.channel === channel && x.controller === controller);
  if (!m) return false;
  const x = Math.max(0, Math.min(127, value)) / 127;
  const key = `midi:${channel}:${controller}`;
  const t = m.target;
  let cmd: Command | null = null;
  if (t.kind === "master-gain") cmd = { type: "set-master-gain", gainDb: Math.round((-60 + 72 * x) * 10) / 10 };
  else if (t.kind === "track-gain") cmd = { type: "set-track-gain", trackId: t.trackId, gainDb: Math.round((-60 + 72 * x) * 10) / 10 };
  else if (t.kind === "track-pan") cmd = { type: "set-track-pan", trackId: t.trackId, pan: Math.round((x * 2 - 1) * 100) / 100 };
  else if (t.kind === "track-mute") cmd = { type: "set-track-mute", trackId: t.trackId, mute: value >= 64 };
  else if (t.kind === "track-solo") cmd = { type: "set-track-solo", trackId: t.trackId, solo: value >= 64 };
  else if (t.kind === "instrument") {
    const track = doc.tracks.find((tr) => tr.id === t.trackId);
    const inst = track?.instrument;
    if (!inst || !isInstrumentKind(inst.kind)) return true;
    const p = INSTRUMENT_PARAMS[inst.kind].find((q) => q.id === t.param);
    if (!p) return true;
    const v = p.unit === "Hz" && p.min > 0 ? p.min * Math.pow(p.max / p.min, x) : p.min + (p.max - p.min) * x;
    const values = { ...((inst as { values?: Record<string, number> }).values ?? {}), [p.id]: Math.round(v * 1000) / 1000 };
    cmd = { type: "set-track-instrument", trackId: t.trackId, instrument: { kind: inst.kind, values } };
    window.clearTimeout(renderTimers.get(t.trackId));
    renderTimers.set(
      t.trackId,
      window.setTimeout(() => {
        const now = engine.get("document").tracks.find((tr) => tr.id === t.trackId);
        for (const c of (now?.clips ?? []).filter((c) => c.notes?.length)) void renderNotes(engine, t.trackId, c.id, c.notes ?? []).catch(() => undefined);
      }, 800),
    );
  }
  if (cmd) engine.dispatchMerged(cmd, key);
  return true;
}
