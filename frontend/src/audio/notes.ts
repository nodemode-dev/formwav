import type { Engine } from "../engine";
import { cleanSynth, DEFAULT_SYNTH, type Clip, type Instrument, type MediaRef, type MidiFx, type NoteEvent, type SynthPatch, type Track } from "../engine/document";
import { instrumentValues, isInstrumentKind } from "../engine/instruments";
import { applySustain, arpeggiate, expressionOf, stackChords } from "../engine/midi";

/**
 * A note clip's edited notes rendered again by the built-in instrument (POST /api/midi/render) and swapped in together
 * with them (set-clip-notes, one undo step). Notes are frames of the clip's media; the engine takes seconds, at that
 * media's own rate.
 */
/**
 * A note clip's notes as a Standard MIDI File (AU-37's export): format 0, one track, 480 ticks per quarter note at the
 * session's tempo and meter (S7: its FF 51 tempo and FF 58 time signature, quarters as the beat), the notes' frames
 * converted to ticks at the media's rate; note-offs come before note-ons at the same tick so a repeated pitch
 * retriggers. Read back by the engine's own reader in tests.
 */
export function midiFile(notes: readonly NoteEvent[], rate: number, bpm = 120, ppq = 480, beatsPerBar = 4): Uint8Array<ArrayBuffer> {
  const ticks = (frames: number) => Math.max(0, Math.round((frames / rate) * (bpm / 60) * ppq));
  const vlq = (v: number) => {
    const out = [v & 0x7f];
    for (v >>= 7; v > 0; v >>= 7) out.unshift((v & 0x7f) | 0x80);
    return out;
  };
  // [tick, order, bytes]: at one tick, note-offs, then a note's lyric (FF 05, L1), then note-ons
  const events: [number, number, number[]][] = [];
  for (const n of notes) {
    if (n.lyric) {
      const word = [...new TextEncoder().encode(n.lyric)];
      events.push([ticks(n.at), 1, [0xff, 0x05, ...vlq(word.length), ...word]]);
    }
    events.push([ticks(n.at), 2, [0x90, n.pitch & 0x7f, n.velocity & 0x7f]]);
    events.push([Math.max(ticks(n.at) + 1, ticks(n.at + n.length)), 0, [0x80, n.pitch & 0x7f, 64]]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const tempo = Math.round(60_000_000 / bpm);
  const meter = Math.min(255, Math.max(1, Math.round(beatsPerBar)));
  const body: number[] = [0x00, 0xff, 0x51, 0x03, (tempo >> 16) & 0xff, (tempo >> 8) & 0xff, tempo & 0xff, 0x00, 0xff, 0x58, 0x04, meter, 2, 24, 8];
  let last = 0;
  for (const [tick, , bytes] of events) {
    body.push(...vlq(tick - last), ...bytes);
    last = tick;
  }
  body.push(0x00, 0xff, 0x2f, 0x00);
  const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const header = [0x4d, 0x54, 0x68, 0x64, ...u32(6), 0x00, 0x00, 0x00, 0x01, (ppq >> 8) & 0xff, ppq & 0xff];
  return new Uint8Array([...header, 0x4d, 0x54, 0x72, 0x6b, ...u32(body.length), ...body]);
}

/** PT-16: notes through a track's MIDI effects in order: transpose (notes leaving 0 to 127 dropped), velocity scaled and
 *  offset (held to 1 to 127), starts quantized to a grid of beats at `bpm` by the strength (lengths kept); S7's
 *  real-time duration (each length times a percentage) and delay (every note later, or earlier down to 0, by ms). */
export function applyMidiFx(notes: readonly NoteEvent[], fx: readonly MidiFx[] | undefined, rate: number, bpm = 120): NoteEvent[] {
  let out = notes.map((n) => ({ ...n }));
  for (const f of fx ?? []) {
    if (f.kind === "transpose") out = out.map((n) => ({ ...n, pitch: n.pitch + f.semitones })).filter((n) => n.pitch >= 0 && n.pitch <= 127);
    else if (f.kind === "velocity") out = out.map((n) => ({ ...n, velocity: Math.max(1, Math.min(127, Math.round(n.velocity * f.scale + f.offset))) }));
    else if (f.kind === "quantize") {
      const grid = (60 / Math.max(1, bpm)) * f.beats * rate;
      out = out.map((n) => ({ ...n, at: Math.max(0, Math.round(n.at + (Math.round(n.at / grid) * grid - n.at) * f.strength)) }));
    } else if (f.kind === "duration") out = out.map((n) => ({ ...n, length: Math.max(1, Math.round((n.length * f.percent) / 100)) }));
    else if (f.kind === "delay") out = out.map((n) => ({ ...n, at: Math.max(0, Math.round(n.at + (f.ms / 1000) * rate)) }));
    else if (f.kind === "arpeggio") out = arpeggiate(out, f, rate, bpm);
    else if (f.kind === "chord") out = stackChords(out, f.chord, f.inversion);
  }
  return out;
}

/** A note clip's notes rendered by its track's instrument (the built-in synth through `synth`, the session's patch
 *  unless one is given), as new media; nothing in the session changes. */
export async function renderNoteMedia(engine: Engine, trackId: string, clipId: string, notes: readonly NoteEvent[], synth?: SynthPatch): Promise<MediaRef> {
  const doc = engine.get("document");
  const track = doc.tracks.find((t) => t.id === trackId);
  const clip = track?.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error("no such clip");
  const media = doc.media[clip.mediaId];
  const rate = media?.sampleRate ?? doc.sampleRate;
  // PT-16: the clip keeps the notes as played; its sound is rendered from them after the track's MIDI effects
  // P1: the sustain pedal holds note ends first, as it did when they were played
  const heard = applyMidiFx(applySustain(notes, clip.controllers), track?.midiFx, rate, doc.tempo?.bpm ?? 120);
  // PT-15: through the track's instrument: a sampler (its sample's own shape, so a near-flat envelope) or a plugin
  const body = {
    ...instrumentBody(track?.instrument, synth ?? doc.synth ?? DEFAULT_SYNTH),
    notes: heard.map((n) => ({ start: n.at / rate, length: n.length / rate, pitch: n.pitch, velocity: n.velocity })),
    rate,
    name: (media?.name ?? "notes").replace(/\.wav$/i, ""),
    // S7: a clip keeps its length when its notes change (it grows when they pass its end), as a DAW's MIDI clip does
    length: clip.sourceIn / rate + clip.length / doc.sampleRate,
    ...expressionOf(clip.controllers, rate),
  };
  return renderBody(body);
}

/** What /api/midi/render needs to play notes through an instrument: a sampler (its sample's own shape, so a near-flat
 *  envelope), a plugin, the subtractive or drum synth with its values in the core's order, or the built-in synth. */
export function instrumentBody(inst: Instrument | undefined, synth: SynthPatch): object {
  // v2.38.0: zones play instead of the one sample, under the sampler's own attack and release
  if (inst?.kind === "sampler" && inst.zones?.length) return { sampler: { media: inst.media, root: inst.root, zones: inst.zones, attack: inst.attack ?? 0.002, release: inst.release ?? 0.3 } };
  if (inst?.kind === "sampler") return { sampler: { media: inst.media, root: inst.root }, patch: { wave: "sine", attack: 0.002, decay: 0, sustain: 1, release: 0.1, gain: 1 } };
  if (inst?.kind === "plugin") return { plugin: inst.id, ...(inst.state ? { pluginState: inst.state } : {}) };
  // P2: an external instrument sounds on its MIDI device, so the clip's own media is silence of the notes' length
  if (inst?.kind === "external") return { patch: { wave: "sine", attack: 0.001, decay: 0, sustain: 1, release: 0.01, gain: 0 } };
  if (inst && isInstrumentKind(inst.kind)) return { instrument: { kind: inst.kind, values: instrumentValues(inst.kind, (inst as { values?: Record<string, number> }).values) } };
  const own = cleanSynth(synth);
  return { patch: { wave: own.wave, attack: own.attack, decay: own.decay, sustain: own.sustain, release: own.release, gain: 0.25, cutoff: own.cutoff, resonance: own.resonance } };
}

async function renderBody(body: object): Promise<MediaRef> {
  const res = await fetch("/api/midi/render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = (await res.json().catch(() => ({}))) as Partial<MediaRef> & { detail?: unknown };
  if (!res.ok || !out.id) throw new Error(typeof out.detail === "string" ? out.detail : `the engine answered ${res.status}`);
  return out as MediaRef;
}

/** S7: notes (none, for an empty clip) rendered by the session's synth with no track around them and lasting at least
 *  `seconds`: the media of a new note clip, or of notes split onto a new track. */
export async function renderPlainNotes(engine: Engine, notes: readonly NoteEvent[], rate: number, seconds: number, name: string): Promise<MediaRef> {
  const own = cleanSynth(engine.get("document").synth ?? DEFAULT_SYNTH);
  return renderBody({
    patch: { wave: own.wave, attack: own.attack, decay: own.decay, sustain: own.sustain, release: own.release, gain: 0.25, cutoff: own.cutoff, resonance: own.resonance },
    notes: notes.map((n) => ({ start: n.at / rate, length: n.length / rate, pitch: n.pitch, velocity: n.velocity })),
    rate,
    name,
    length: seconds,
  });
}

/** v2.41.0: whether a track's note clips play as MIDI in the core (the built-in synth or a built-in instrument); a
 *  sampler, a plug-in instrument or an external device still plays its clips' rendered media. */
export function playsAsMidi(inst: Instrument | undefined): boolean {
  return !inst || isInstrumentKind(inst.kind) || (pluginNotes && inst.kind === "plugin");
}

// v2.42.0: whether the output is the engine's native one, where a plug-in instrument plays its note clips' notes in
// its helper (the browser's engine cannot host it, so there the rendered media still plays)
let pluginNotes = false;
export function setPluginNotes(on: boolean): void {
  pluginNotes = on;
}

/** A note clip's notes changed, or its track's sound did (the same notes given again): a track that plays as MIDI
 *  takes the notes at once, one undo step for a change and none for the same notes (the clip only marked stale), the
 *  bounce following; any other renders first, as before. */
export async function renderNotes(engine: Engine, trackId: string, clipId: string, notes: readonly NoteEvent[]): Promise<void> {
  const doc = engine.get("document");
  const track = doc.tracks.find((t) => t.id === trackId);
  const clip = track?.clips.find((c) => c.id === clipId);
  if (track && clip && playsAsMidi(track.instrument)) {
    const same = JSON.stringify(clip.notes ?? []) === JSON.stringify(notes);
    if (same) engine.dispatchQuiet({ type: "set-clip-notes", trackId, clipId, notes });
    else engine.dispatch({ type: "set-clip-notes", trackId, clipId, notes });
    scheduleBounce(engine);
    return;
  }
  const media = await renderNoteMedia(engine, trackId, clipId, notes);
  engine.dispatch({ type: "set-clip-notes", trackId, clipId, notes, media });
}

// v2.41.0: the bounce: each stale note clip's media rendered again once edits have paused, applied without an undo
// step, and only if the clip still holds the notes it was rendered from
let bounceTimer = 0;
let bouncing: Promise<Unrendered[]> | null = null;

/** A note clip still playing an older rendering than its notes, and why, where the engine said. */
export interface Unrendered {
  track: Track;
  clip: Clip;
  reason: string;
}
export function scheduleBounce(engine: Engine, ms = 1500): void {
  window.clearTimeout(bounceTimer);
  bounceTimer = window.setTimeout(() => void bounceNow(engine), ms);
}

/** Every stale note clip's media rendered now; a clip that fails is passed over, and those left stale come back. */
export function bounceNow(engine: Engine): Promise<Unrendered[]> {
  window.clearTimeout(bounceTimer);
  const stale = () => engine.get("document").tracks.flatMap((track) => track.clips.filter((c) => c.stale && c.notes).map((clip) => ({ track, clip })));
  const run = async () => {
    const failed = new Map<string, { clip: Clip; reason: string }>();
    for (let pass = 0, most = 500 + stale().length; pass < most; pass++) {
      const hit = stale().find(({ clip }) => failed.get(clip.id)?.clip !== clip);
      if (!hit) break;
      const { track, clip } = hit;
      const notes = clip.notes ?? [];
      let media: MediaRef;
      try {
        media = await renderNoteMedia(engine, track.id, clip.id, notes);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn("formwav bounce:", reason);
        failed.set(clip.id, { clip, reason });
        continue;
      }
      const now = engine.get("document").tracks.find((t) => t.id === track.id)?.clips.find((c) => c.id === clip.id);
      if (!now?.stale) continue;
      if (JSON.stringify(now.notes ?? []) !== JSON.stringify(notes)) continue;
      if (!engine.dispatchQuiet({ type: "set-clip-notes", trackId: track.id, clipId: clip.id, notes, media })) failed.set(clip.id, { clip, reason: "" });
    }
    return stale().map(({ track, clip }) => ({ track, clip, reason: failed.get(clip.id)?.reason ?? "" }));
  };
  const mine = (bouncing ?? Promise.resolve()).then(run, run).finally(() => {
    if (bouncing === mine) bouncing = null;
  });
  bouncing = mine;
  return mine;
}

/** What an export waits for, so what it writes is what plays: every stale note clip rendered, or an error naming those
 *  in `heard` that could not be. */
export async function notesRendered(engine: Engine, heard: (track: Track, clip: Clip) => boolean): Promise<void> {
  const left = (await bounceNow(engine)).filter(({ track, clip }) => heard(track, clip));
  if (!left.length) return;
  const { media } = engine.get("document");
  const names = [...new Set(left.map(({ track, clip }) => clip.name ?? media[clip.mediaId]?.name.replace(/\.wav$/i, "") ?? track.name))];
  const reason = left.find((x) => x.reason)?.reason;
  throw new Error(`These note clips could not be rendered: ${names.join(", ")}${reason ? ` (${reason})` : ""}`);
}
