import type { Engine, SessionDoc } from "../engine";
import { cleanSynth, DEFAULT_SYNTH, fadeCode, zoneValues, type Bus, type Instrument, type SamplerZone, type SynthPatch, type Track, type TrackFx } from "../engine/document";
import { INSTRUMENT_CODES, instrumentValues, isInstrumentKind, type InstrumentKind } from "../engine/instruments";
import { processorSpec } from "../engine/processors";
import type { WorkletBus, WorkletClip, WorkletMessage, WorkletReply } from "./player-worklet";
import workletUrl from "./player-worklet.ts?worker&url";
import { NativeNode, nativeChoice } from "./native-node";
import { LAYOUT_IDS, placeRecord } from "./surround";
import { applyMidiFx, playsAsMidi, setPluginNotes } from "./notes";
import { applySustain } from "../engine/midi";
import { playedMedia, wantedPieces } from "./windows";

const CORE_URL = "/core/formwav_dsp.wasm";

export interface ClipPlan {
  clips: WorkletClip[];
  end: number;
  skipped: number;
  /** PT-38, AA-11: placed clips as records of seven (index, then speaker gains), and whether the core folds its bus. */
  places?: number[];
  /** S16: placed tracks' own buses as records of seven (the bus id, then the place). */
  busPlaces?: number[];
  fold?: boolean;
  /** PT-42, S16: the bus's layout id (surround.ts LAYOUT_IDS: 0 5.1, 1 first-order ambisonics, 2 to 12 stereo to 9.1.6). */
  surroundFormat?: number;
  buses: WorkletBus[];
  /** Master fader in dB (0 turns the master stage off). */
  masterDb: number;
  /** S9: the master's volume lane (time, dB pairs), which replaces masterDb while present. */
  masterPoints?: number[];
  /** The processor stages' specs, which a stage [20, k, ...] names by k. */
  processors: string[];
  /** Whose each processor is, by k: a track's insert (its place in the track's fx), or a bus's (null). */
  processorTracks: ({ trackId: string; fx: number } | null)[];
  /** The pan law for a mono source, in the core's codes (0 the balance, 1 to 3 for -3, -4.5 and -6 dB). */
  panLaw: number;
  /** S17: the fader gain a track's own bus applies after its inserts, by the track's place in the document; the core
   * meters a track at its clips, ahead of that bus, so its strip meter is scaled by it. */
  meterGains?: number[];
  /** S17: the hosted plug-ins a stage [21, k, ...] names by k (native output and the export host them). */
  plugins?: MixPlugin[];
  /** v2.48.0: the mix's bus id (native output's too) by a user bus's id, or `track:<id>` for a track's own bus. */
  busIds?: ReadonlyMap<string, number>;
}

/** S17: a hosted plug-in as the mix names it: the engine's name for it (plugin:clap:<path>), its saved state (base64)
 *  and its values by parameter (p<id>). */
export interface MixPlugin {
  name: string;
  state?: string;
  values?: Record<string, number>;
}

const FILTERS: ReadonlySet<string> = new Set(["highpass", "lowpass", "peak", "lowshelf", "highshelf"]);
const PAN_LAWS: Readonly<Record<string, number>> = { "-3": 1, "-4.5": 2, "-6": 3 };

/** The filters' automation for a bus chain flatStages builds (a track's own bus), numbered by its stages; param 0
 *  frequency, 1 gain, 2 Q; points flat [time, value, ...]. */
export function flatStagesAuto(fx: readonly TrackFx[] | undefined): { stage: number; param: number; points: number[] }[] {
  const out: { stage: number; param: number; points: number[] }[] = [];
  let stage = 0;
  for (const f of fx ?? []) {
    if (f.bypass) continue;
    if (f.kind === "highpass" || f.kind === "lowpass" || f.kind === "peak" || f.kind === "lowshelf" || f.kind === "highshelf") {
      (["freq", "gain", "q"] as const).forEach((key, param) => {
        const pts = f.automation?.[key];
        if (pts?.length) out.push({ stage, param, points: pts.flatMap((p) => [p.time, p.value]) });
      });
    }
    stage++;
  }
  return out;
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** Enabled effect stages as flat [kind, freq, gainDb, q, ...] in the core's codes (backend render.py FX_KINDS, core fx.rs). */
export function flatFx(fx: readonly TrackFx[] | undefined): number[] {
  const codes = { highpass: 1, lowpass: 2, peak: 3, lowshelf: 4, highshelf: 5 } as const;
  return (fx ?? []).flatMap((f) => {
    if (f.bypass || f.kind === "compressor" || f.kind === "reverb" || f.kind === "voice" || f.kind === "processor" || f.kind === "plugin" || f.kind === "rack") return [];
    // RX-24, RX-40, RX-49: the denoiser rides the clip chain as kind 7, its reduction and sensitivity in the filter slots
    if (f.kind === "denoise") return [7, f.reductionDb, f.sensitivityDb, 0];
    if (f.kind === "echo") return [9, f.delayMs, f.feedback, f.mix];
    if (f.kind === "chorus") return [10, f.rateHz, f.depthMs, f.mix];
    if (f.kind === "limiter") return [11, f.ceilingDb, f.releaseMs, 0];
    if (f.kind === "tremolo") return [12, f.rateHz, f.depth, f.spread];
    if (f.kind === "gate") return [13, f.thresholdDb, f.releaseMs, f.rangeDb];
    if (f.kind === "phaser") return [14, f.rateHz, f.depth, f.feedback];
    if (f.kind === "flanger") return [15, f.rateHz, f.depthMs, f.feedback];
    if (f.kind === "dehum") return [17, f.baseHz, f.harmonics, f.q];
    if (f.kind === "declick") return [18, f.sensitivity, f.maxMs, 0];
    if (f.kind === "dereverb") return [19, f.t60, f.reductionDb, 0];
    return [codes[f.kind], f.freq, f.gainDb, f.q];
  });
}

/** The filters' parameter automation (PT-19) for the clip chain flatFx builds, numbered by its stages (bypassed
 * filters and compressors skipped, as there); param 0 frequency, 1 gain, 2 Q; points flat [time, value, ...]. */
export function flatFxAuto(fx: readonly TrackFx[] | undefined): { stage: number; param: number; points: number[] }[] {
  const out: { stage: number; param: number; points: number[] }[] = [];
  let stage = 0;
  for (const f of fx ?? []) {
    if (f.bypass || f.kind === "compressor" || f.kind === "reverb" || f.kind === "voice" || f.kind === "processor" || f.kind === "plugin" || f.kind === "rack") continue;
    if (f.kind === "denoise" || f.kind === "echo" || f.kind === "chorus" || f.kind === "limiter" || f.kind === "tremolo" || f.kind === "gate" || f.kind === "phaser" || f.kind === "flanger" || f.kind === "dehum" || f.kind === "declick" || f.kind === "dereverb") {
      stage++; // a place in the chain, nothing to automate
      continue;
    }
    (["freq", "gain", "q"] as const).forEach((key, param) => {
      const pts = f.automation?.[key];
      if (pts?.length) out.push({ stage, param, points: pts.flatMap((p) => [p.time, p.value]) });
    });
    stage++;
  }
  return out;
}

/** Enabled stages of any kind as flat [kind, a, b, c, d, e, ...] for bus and master chains (backend render.py _stage,
 * core fx.rs Stage::design): filters carry frequency, gain and Q; the compressor (6) threshold, ratio, attack, release
 * and makeup. */
export function flatStages(fx: readonly TrackFx[] | undefined, processors?: string[], plugins?: MixPlugin[]): number[] {
  const codes = { highpass: 1, lowpass: 2, peak: 3, lowshelf: 4, highshelf: 5 } as const;
  return (fx ?? []).flatMap((f) => {
    if (f.bypass) return [];
    if (f.kind === "plugin") {
      // S17: a hosted plug-in (21), by its place in the mix's plug-in list; only native output and the export host it
      if (!plugins) return [];
      plugins.push({ name: f.name, ...(f.state ? { state: f.state } : {}), ...(f.values ? { values: f.values } : {}) });
      return [21, plugins.length - 1, 0, 0, 0, 0];
    }
    if (f.kind === "processor") {
      if (!processors) return [];
      processors.push(processorSpec(f.id, f.values));
      return [20, processors.length - 1, 0, 0, 0, 0];
    }
    if (f.kind === "compressor") return [6, f.thresholdDb, f.ratio, f.attackMs, f.releaseMs, f.makeupDb];
    if (f.kind === "denoise") return [7, f.reductionDb, f.sensitivityDb, 0, 0, 0];
    if (f.kind === "reverb") return [8, f.room, f.damping, f.mix, f.width, 0];
    if (f.kind === "echo") return [9, f.delayMs, f.feedback, f.mix, 0, 0];
    if (f.kind === "chorus") return [10, f.rateHz, f.depthMs, f.mix, 0, 0];
    if (f.kind === "limiter") return [11, f.ceilingDb, f.releaseMs, 0, 0, 0];
    if (f.kind === "tremolo") return [12, f.rateHz, f.depth, f.spread, 0, 0];
    if (f.kind === "gate") return [13, f.thresholdDb, f.releaseMs, f.rangeDb, 0, 0];
    if (f.kind === "phaser") return [14, f.rateHz, f.depth, f.feedback, 0, 0];
    if (f.kind === "flanger") return [15, f.rateHz, f.depthMs, f.feedback, 0, 0];
    if (f.kind === "voice") return [16, f.strength, 0, 0, 0, 0];
    if (f.kind === "dehum") return [17, f.baseHz, f.harmonics, f.q, 0, 0];
    if (f.kind === "declick") return [18, f.sensitivity, f.maxMs, 0, 0, 0];
    if (f.kind === "dereverb") return [19, f.t60, f.reductionDb, 0, 0, 0];
    if (f.kind === "rack") {
      // v2.42.0: RACK (22, the mix), each chain's RACK_CHAIN (23, gain dB, pan, muted) and its stages, RACK_END (24)
      const chains = f.chains.flatMap((c) => [23, c.gainDb, c.pan, c.mute ? 1 : 0, 0, 0, ...flatStages(c.fx.filter((x) => x.kind !== "rack"), processors, plugins)]);
      return [22, f.mix, 0, 0, 0, 0, ...chains, 24, 0, 0, 0, 0, 0];
    }
    return [codes[f.kind], f.freq, f.gainDb, f.q, 0, 0];
  });
}

/** A dB envelope's value at `t`, interpolated in linear gain between points and held outside them, as the core does. */
function envGain(points: [number, number][], t: number): number {
  if (t <= points[0][0]) return 10 ** (points[0][1] / 20);
  for (let i = 1; i < points.length; i++) {
    const [t1, d1] = points[i];
    if (t <= t1) {
      const [t0, d0] = points[i - 1];
      const g0 = 10 ** (d0 / 20);
      const g1 = 10 ** (d1 / 20);
      return t1 === t0 ? g1 : g0 + ((g1 - g0) * (t - t0)) / (t1 - t0);
    }
  }
  return 10 ** (points[points.length - 1][1] / 20);
}

/** AU-34: a clip envelope's gain at `t`, interpolated in dB between points (exponential: halfway between
 *  gains of 1 and 0.25 a reference render measures 0.5004) and held outside them. */
function clipEnvGain(points: [number, number][], t: number): number {
  if (t <= points[0][0]) return 10 ** (points[0][1] / 20);
  for (let i = 1; i < points.length; i++) {
    const [t1, d1] = points[i];
    if (t <= t1) {
      const [t0, d0] = points[i - 1];
      return 10 ** ((t1 === t0 ? d1 : d0 + ((d1 - d0) * (t - t0)) / (t1 - t0)) / 20);
    }
  }
  return 10 ** (points[points.length - 1][1] / 20);
}

/**
 * A clip's envelope (session times, dB) as the flat gain points the core takes, multiplied with the track's volume
 * automation when it has some. The core interpolates in gain, so the clip's dB curve is sampled in steps of at most
 * 0.1 dB (within about 1e-5 of the curve), and with automation the product also at every breakpoint of both and eight
 * times inside each span. Points before the session start fold into one at 0.
 */
function clipEnvelope(clipPoints: [number, number][], trackFlat: number[] | undefined): number[] {
  const track: [number, number][] = [];
  for (let i = 0; trackFlat && i + 1 < trackFlat.length; i += 2) track.push([trackFlat[i], trackFlat[i + 1]]);
  const times = new Set<number>(clipPoints.map((p) => p[0]));
  for (const p of track) times.add(p[0]);
  const sorted = [...times].sort((a, b) => a - b);
  for (let i = 0; i + 1 < sorted.length; i++) {
    const [a, b] = [sorted[i], sorted[i + 1]];
    const rise = Math.abs(20 * Math.log10(clipEnvGain(clipPoints, b) / clipEnvGain(clipPoints, a)));
    const steps = Math.max(track.length ? 8 : 1, Math.ceil(rise / 0.1));
    for (let k = 1; k < steps; k++) times.add(Math.round(a + ((b - a) * k) / steps));
  }
  const at = [...times].filter((t) => t >= 0);
  if (sorted[0] < 0) at.push(0);
  const out: number[] = [];
  for (const t of [...new Set(at)].sort((a, b) => a - b)) {
    const g = clipEnvGain(clipPoints, t) * (track.length ? envGain(track, t) : 1);
    out.push(t, 20 * Math.log10(Math.max(g, 1e-6)));
  }
  return out;
}

/**
 * S9: a track's volume as the one lane the core plays, its fader or volume lane times its VCA's fader or lane times
 * its trim lane, silenced (-300 dB) where its mute lane is on. Without a VCA lane, a trim lane or a mute lane it is the
 * volume lane as before (or none). Combined lanes are sampled at every breakpoint and eight times inside each span
 * (each lane linear in gain, as the core plays one), and a mute step is two points at its time, before and after.
 */
export function trackVolume(track: Track, vca: { gainDb: number; automation?: readonly { time: number; value: number }[] } | undefined): number[] | undefined {
  const lanes = track.autoOff === true ? undefined : track.automation;
  const pts = (l: readonly { time: number; value: number }[] | undefined) => (l?.length ? l.map((p) => [p.time, p.value] as [number, number]) : null);
  const volume = pts(lanes?.volume);
  const vcaLane = pts(vca?.automation);
  const trim = pts(lanes?.trim);
  const mute = lanes?.mute?.length ? lanes.mute : null;
  if (!vcaLane && !trim && !mute) return volume ? volume.flat() : undefined;
  const base = new Set<number>();
  for (const l of [volume, vcaLane, trim]) for (const p of l ?? []) base.add(p[0]);
  const sorted = [...base].sort((a, b) => a - b);
  const times = new Set<number>(sorted);
  for (let i = 0; i + 1 < sorted.length; i++) for (let k = 1; k < 8; k++) times.add(Math.round(sorted[i] + ((sorted[i + 1] - sorted[i]) * k) / 8));
  if (!times.size) times.add(0);
  const steps = new Map<number, [boolean, boolean]>();
  if (mute) for (let i = 1; i < mute.length; i++) if (mute[i].value !== mute[i - 1].value) steps.set(mute[i].time, [mute[i - 1].value >= 0.5, mute[i].value >= 0.5]);
  for (const t of steps.keys()) times.add(t);
  const muted = (t: number) => {
    if (!mute) return false;
    let on = mute[0].value >= 0.5;
    for (const p of mute) if (p.time <= t) on = p.value >= 0.5;
    return on;
  };
  const gain = (t: number) => (volume ? envGain(volume, t) : 10 ** (track.gainDb / 20)) * (vcaLane ? envGain(vcaLane, t) : 10 ** ((vca?.gainDb ?? 0) / 20)) * (trim ? envGain(trim, t) : 1);
  const db = (g: number, off: boolean) => (off ? -300 : 20 * Math.log10(Math.max(g, 1e-15)));
  const out: number[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const step = steps.get(t);
    const g = gain(t);
    if (step) out.push(t, db(g, step[0]), t, db(g, step[1]));
    else out.push(t, db(g, muted(t)));
  }
  return out;
}

/** S10: the buses that sound (neither muted nor playing into a muted bus), each after every bus that plays into it
 *  (the longest way to the master first, the document's order kept among equals), as the export orders them. */
export function busOrder(doc: SessionDoc): Bus[] {
  const all = doc.buses ?? [];
  const path = (b: Bus) => {
    const out: Bus[] = [];
    for (let at: Bus | undefined = b; at && !out.includes(at); at = all.find((x) => x.id === at?.out)) out.push(at);
    return out;
  };
  const live = all.filter((b) => !path(b).some((x) => x.mute));
  return live.map((b) => [b, path(b).length] as const).sort((a, b) => b[1] - a[1]).map(([b]) => b);
}

/** S9: a send's level as its lane (dB) times the track's volume points, or its static level when it has no lane. */
function sendPoints(main: number[] | undefined, lane: readonly { time: number; value: number }[] | undefined): number[] | undefined {
  if (!lane?.length) return main;
  return clipEnvelope(lane.map((p) => [p.time, p.value] as [number, number]), main);
}

/** AU-36: how many output samples `end` samples of session take under a time track: the integral of 1 / speed, exact
 *  for each linear or logarithmic segment, the speed held before the first point and after the last (as the worklet
 *  and the export renderer play it). */
export function timeTrackLength(end: number, points: readonly { at: number; speed: number }[] | undefined, log: boolean): number {
  if (!points || points.length < 2) return end;
  const first = points[0];
  const last = points[points.length - 1];
  if (end <= first.at) return end / first.speed;
  let total = first.at / first.speed;
  for (let i = 1; i < points.length && points[i - 1].at < end; i++) {
    const a = points[i - 1];
    const b = points[i];
    const span = b.at - a.at;
    if (span <= 0) continue;
    const len = Math.min(b.at, end) - a.at;
    const f = len / span;
    const s0 = a.speed;
    const s1 = log ? s0 * (b.speed / s0) ** f : s0 + (b.speed - s0) * f;
    if (Math.abs(s1 - s0) < 1e-12) total += len / s0;
    else total += log ? (len * (1 / s0 - 1 / s1)) / Math.log(s1 / s0) : (len * Math.log(s1 / s0)) / (s1 - s0);
  }
  if (end > last.at) total += (end - last.at) / last.speed;
  return total;
}

/** PT-33: a clip's chain in the core: its own filters, then its own compressor, then its track's filters (clip
 *  effects ahead of the track's inserts). The core applies a clip's gain after its chain, so the compressor's
 *  threshold is lowered by the clip gain: compressing the clip at its clip gain is the same as compressing the file at
 *  that threshold and applying the gain after. The track's automation stage numbers move past the clip's stages. */
export function clipChain(
  clip: { fx?: readonly TrackFx[]; gainDb: number },
  trackFx: number[],
  trackAuto: { stage: number; param: number; points: number[] }[],
): { fx?: number[]; fxAuto?: { stage: number; param: number; points: number[] }[]; comp?: number[] } {
  const own = flatFx(clip.fx);
  const comp = clip.fx?.find((f): f is Extract<TrackFx, { kind: "compressor" }> => f.kind === "compressor" && !f.bypass);
  const ahead = own.length / 4 + (comp ? 1 : 0);
  const fx = [...own, ...trackFx];
  const fxAuto = trackAuto.map((a) => ({ ...a, stage: a.stage + ahead }));
  return {
    ...(fx.length ? { fx } : {}),
    ...(fxAuto.length ? { fxAuto } : {}),
    ...(comp ? { comp: [own.length / 4, comp.thresholdDb - clip.gainDb, comp.ratio, comp.attackMs, comp.releaseMs, comp.makeupDb] } : {}),
  };
}

/** A chain's sidechains: each live compressor or gate naming a key (a track's or a bus's id), by its place among the
 *  stages flatStages builds (backend render.py keyed_stages). */
export function keyedStages(fx: readonly TrackFx[] | undefined): [number, string][] {
  return (fx ?? []).filter((f) => !f.bypass).flatMap((f, si): [number, string][] => ((f.kind === "compressor" || f.kind === "gate") && f.key ? [[si, f.key]] : []));
}

export function planClips(doc: SessionDoc, sources: Map<string, number>): ClipPlan {
  const soloed = doc.tracks.some((t) => t.solo && !t.inactive);
  // sidechains as [bus id, stage, the id the key names], resolved once every bus has its id
  const keyed: [number, number, string][] = [];
  const refs = new Set([...doc.tracks.map((t) => t.fx), ...(doc.buses ?? []).map((b) => b.fx)].flatMap((fx) => keyedStages(fx).map(([, ref]) => ref)));
  const busIndex = new Map<string, number>();
  const mutedBuses = new Set<string>();
  const buses: WorkletBus[] = [];
  const processors: string[] = [];
  const processorTracks: ({ trackId: string; fx: number } | null)[] = [];
  const plugins: MixPlugin[] = [];
  const live = busOrder(doc);
  for (const bus of doc.buses ?? []) if (!live.includes(bus)) mutedBuses.add(bus.id);
  for (const bus of live) {
    const id = buses.length + 1;
    busIndex.set(bus.id, id);
    const busStages = flatStages(bus.fx, processors, plugins);
    while (processorTracks.length < processors.length) processorTracks.push(null);
    buses.push({ id, gain: dbToGain(bus.gainDb), pan: bus.pan ?? 0, ...(busStages.length ? { stages: busStages } : {}) });
    for (const [si, ref] of keyedStages(bus.fx)) keyed.push([id, si, ref]);
  }
  for (const [k, bus] of live.entries()) {
    const out = bus.out ? live.findIndex((b) => b.id === bus.out) : -1;
    if (out >= 0) buses[k].out = out + 1;
  }
  const clips: WorkletClip[] = [];
  // PT-38, AA-11: each placed clip as a record of seven numbers (its index in `clips`, then its speaker gains in SMPTE
  // order), for the core's six-channel bus when the session hears its fold-down
  const places: number[] = [];
  const busPlaces: number[] = [];
  const meterGains: number[] = [];
  let end = 0;
  let skipped = 0;
  for (const track of doc.tracks) {
    const vca = track.vcaId !== undefined ? (doc.vcas ?? []).find((v) => v.id === track.vcaId) : undefined;
    const silent = !!(track.inactive || track.mute || vca?.mute || (soloed && !track.solo && !track.soloSafe) || (track.busId !== undefined && mutedBuses.has(track.busId)));
    // a muted or soloed-away track a sidechain listens to still plays into its own bus, silent there, as the key
    if (silent && (track.inactive || !refs.has(track.id))) continue;
    let bus = track.busId !== undefined ? busIndex.get(track.busId) ?? 0 : 0;
    const off = track.autoOff === true;
    let fxFlat = flatFx(track.fx);
    let fxAuto = off ? [] : flatFxAuto(track.fx);
    const volumePoints = trackVolume(track, vca);
    const folded = !!vca?.automation?.length || (!off && !!(track.automation?.trim?.length || track.automation?.mute?.length));
    // the track's static level (its fader and its VCA's), which the clips carry, or its own bus after the inserts
    let faderDb = (volumePoints ? 0 : track.gainDb) + (folded ? 0 : vca?.gainDb ?? 0);
    let busFaderDb = 0;
    if ((track.fx ?? []).some((f) => !FILTERS.has(f.kind) && !f.bypass) || refs.has(track.id)) {
      // Every stage but the five filters runs on the track's sum, as in exports: a compressor or a gate must see the
      // sum, a reverb's or an echo's tail rings on past each clip's end, and a stage that delays its signal is read
      // ahead only on a bus (RX-16); its own bus (centre) carries the whole chain and the filters' automation.
      // S16: a placed track's own bus plays at the track's place in the surround bus (the core's bus places).
      // C7: a track routed to a user bus has one too, playing into that bus. S17: the bus plays at the track's fader,
      // so the fader comes after the inserts; a volume lane still rides the clips, ahead of them.
      const user = bus;
      // a session mixed before v2.18.5 keeps its faders on the clips, ahead of the inserts, as it was mixed
      if (!doc.fadersBeforeInserts) {
        busFaderDb = faderDb;
        faderDb = 0;
        meterGains[doc.tracks.indexOf(track)] = dbToGain(busFaderDb);
      }
      bus = buses.length + 1;
      buses.push({ id: bus, gain: silent ? 0 : dbToGain(busFaderDb), pan: 0, stages: flatStages(track.fx, processors, plugins), ...(off ? {} : { fxAuto: flatStagesAuto(track.fx) }), ...(user ? { out: user } : {}) });
      busIndex.set(`track:${track.id}`, bus);
      for (const [si, ref] of keyedStages(track.fx)) if (ref !== track.id) keyed.push([bus, si, ref]);
      if (!user && doc.surroundFold && track.surround) busPlaces.push(bus, ...placeRecord(track.surround));
      // flatStages adds one spec per live processor, in the chain's order
      (track.fx ?? []).forEach((f, i) => {
        if (f.kind === "processor" && !f.bypass) processorTracks.push({ trackId: track.id, fx: i });
      });
      fxFlat = [];
      fxAuto = [];
    }
    const panPoints = !off && track.automation?.pan?.length ? track.automation.pan.flatMap((p) => [p.time, p.value]) : undefined;
    // PT-38, AA-11: a session hearing its 5.1 as a fold-down gives the core each placed clip's speaker gains, and the
    // core plays its six-channel bus folded to stereo (the engine's stereo mix does the same)
    const s = track.surround;
    // S16: the place itself goes to the core, which computes the speaker gains for the session's layout
    const record = !doc.surroundFold || !s ? null : placeRecord(s);
    for (const given of track.clips) {
      if (given.mute) continue;
      // S13: a clip whose clip gain is bypassed plays at 0 dB with no gain line (both kept for when it is back on)
      const clip = given.gainBypass ? { ...given, gainDb: 0, envelope: undefined } : given;
      // A pitched clip plays its derived render (non-destructive pitch; same length as the original).
      const playId = playedMedia(doc, clip);
      const media = doc.media[playId];
      // v2.41.0: a note clip played as MIDI reads its own note source (its notes and its track's instrument in the core)
      const noteSource = sources.get(`note:${clip.id}`);
      const source = noteSource ?? sources.get(playId);
      if (source === undefined || (noteSource === undefined && !media)) continue;
      if (noteSource === undefined && media && media.sampleRate !== doc.sampleRate) {
        skipped++;
        continue;
      }
      const envPoints = clip.envelope?.length ? clipEnvelope(clip.envelope.map((p) => [clip.start + p.at - clip.sourceIn, p.db] as [number, number]), volumePoints) : volumePoints;
      clips.push({
        source,
        start: clip.start,
        sourceIn: clip.sourceIn,
        length: clip.length,
        gain: (track.invert ? -1 : 1) * dbToGain(faderDb + (track.trimDb ?? 0) + clip.gainDb),
        pan: panPoints ? 0 : track.pan ?? 0,
        gainPoints: envPoints,
        panPoints,
        ...clipChain(clip, fxFlat, fxAuto),
        fadeIn: clip.fadeIn ?? 0,
        fadeOut: clip.fadeOut ?? 0,
        fadeShape: fadeCode(clip),
        bus,
        track: silent ? 0 : doc.tracks.indexOf(track) + 1,
      });
      if (record) places.push(clips.length - 1, ...record);
      // PT-18, post-fader sends: the clip again, into the send's bus at the send level, with its own insert state and
      // envelopes, not metered as the track (track 0)
      const main = clips[clips.length - 1];
      for (const send of silent ? [] : track.sends ?? []) {
        const sendBus = busIndex.get(send.busId);
        if (sendBus === undefined || mutedBuses.has(send.busId) || send.mute) continue;
        // S10: a pre-fader send takes the clip before the track's fader, volume lane and VCA (after trim, polarity and
        // the clip's own gain and line); a send's own pan replaces the track's
        const ownLine = clip.envelope?.length ? clip.envelope.map((p) => [clip.start + p.at - clip.sourceIn, p.db] as [number, number]) : null;
        const baseGain = send.pre ? (track.invert ? -1 : 1) * dbToGain((track.trimDb ?? 0) + clip.gainDb) : main.gain * dbToGain(busFaderDb);
        const basePoints = send.pre ? (ownLine ? clipEnvelope(ownLine, undefined) : undefined) : main.gainPoints;
        const lane = off ? undefined : send.automation;
        const panned = typeof send.pan === "number";
        clips.push({ ...main, gain: baseGain * (lane?.length ? 1 : dbToGain(send.gainDb)), gainPoints: sendPoints(basePoints, lane), pan: panned ? (send.pan as number) : main.pan, panPoints: panned ? undefined : main.panPoints, bus: sendBus, track: 0 });
      }
      if (!silent) end = Math.max(end, clip.start + clip.length);
    }
  }
  // a key naming a playing track's or bus's id listens to its bus; one naming a muted bus or a silenced track hears
  // silence (0); one naming nothing in the session (a removed track) is left out, the stage hearing its own signal
  const named = new Set([...doc.tracks.map((t) => t.id), ...(doc.buses ?? []).map((b) => b.id)]);
  for (const [id, si, ref] of keyed) {
    if (!named.has(ref)) continue;
    const target = buses.find((b) => b.id === id);
    if (target) target.keys = [...(target.keys ?? []), si, busIndex.get(ref) ?? busIndex.get(`track:${ref}`) ?? 0];
  }
  const masterLane = doc.masterAutomation?.length ? doc.masterAutomation.flatMap((p) => [p.time, p.value]) : undefined;
  return { clips, end, skipped, buses, masterDb: masterLane ? 0 : doc.masterGainDb ?? 0, ...(masterLane ? { masterPoints: masterLane } : {}), places, busPlaces, fold: !!doc.surroundFold && (places.length > 0 || busPlaces.length > 0), surroundFormat: LAYOUT_IDS[doc.spatialFormat ?? "5.1"] ?? 0, processors, processorTracks, panLaw: PAN_LAWS[doc.panLaw ?? ""] ?? 0, ...(plugins.length ? { plugins } : {}), ...(meterGains.length ? { meterGains } : {}), busIds: busIndex };
}

let heardBuses: ReadonlyMap<string, number> = new Map();

/** v2.48.0: the bus id the mix playing now gives a user bus (its id) or a track's own bus (`track:<id>`), so a
 *  plug-in's editor opens on the insert of that bus; undefined when that bus is not in the mix. */
export function mixBusFor(scope: string): number | undefined {
  return heardBuses.get(scope);
}

function send(node: AudioWorkletNode, message: WorkletMessage, transfer: Transferable[] = []): void {
  node.port.postMessage(message, transfer);
}

/** issue #56: how long a request to the audio core may go unanswered before it fails rather than waiting for ever */
const REQUEST_MS = 120_000;
const RESUME_MS = 10_000;

/** issue #56: the browser's audio started, or a reason: on a system whose output the browser cannot open, resume never
 *  settles. Native output does not wait on it, since its sound does not go through the browser. */
async function resumeAudio(ctx: AudioContext | null, node: AudioWorkletNode): Promise<void> {
  if (!ctx || ctx.state === "running") return;
  if ((node as unknown) instanceof NativeNode) {
    void ctx.resume().catch(() => undefined);
    return;
  }
  let timer = 0;
  const late = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`the browser's audio output did not start within ${RESUME_MS / 1000} s; choose Native output in the status bar, or check the system's sound settings`)), RESUME_MS);
  });
  try {
    await Promise.race([ctx.resume(), late]);
  } finally {
    clearTimeout(timer);
  }
}

function request(node: AudioWorkletNode, message: WorkletMessage, match: (reply: WorkletReply) => boolean, transfer: Transferable[] = []): Promise<WorkletReply> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      node.port.removeEventListener("message", onMessage);
      (node as Partial<EventTarget>).removeEventListener?.("processorerror", onCrash);
    };
    // issue #56: the core's error reply (a file it could not hold, memory it could not grow) and a crashed processor
    // end the wait with the reason, so play reports it instead of staying on "Loading audio"
    const onMessage = (e: MessageEvent<WorkletReply>) => {
      if (match(e.data)) {
        done();
        resolve(e.data);
      } else if (e.data.type === "error") {
        done();
        reject(new Error(`the audio core: ${e.data.message}`));
      }
    };
    const onCrash = () => {
      done();
      reject(new Error("the audio core stopped; reload the window to start it again"));
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`the audio core did not answer within ${REQUEST_MS / 1000} s`));
    }, REQUEST_MS);
    node.port.addEventListener("message", onMessage);
    // native output's stand-in node has a port and no events of its own
    (node as Partial<EventTarget>).addEventListener?.("processorerror", onCrash);
    node.port.start();
    send(node, message, transfer);
  });
}

/** What a streamed source needs: its size, and the frame to start from (the one under the playhead). */
interface StreamInfo {
  frames: number;
  channels: number;
  rate: number;
  from: number;
}

/** Streamed sources' progress, frames filled of frames total, by media id. */
export const streamProgress = new Map<string, [number, number]>();

/** One streamed source's fill: pieces still to fetch (in order), pieces written, and plays waiting for pieces. */
interface StreamCtl {
  chunk: number;
  total: number;
  queue: number[];
  filled: Set<number>;
  waiters: { need: number[]; resolve: () => void; reject: (err: Error) => void }[];
  running: boolean;
  /** issue #56: how a piece is fetched, so a play that needs pieces after the fetching stopped starts it again */
  fetchAt?: (start: number) => Promise<boolean>;
  /** AP-05: a source held in part: how many pieces at once, which ones the next AHEAD_SECONDS play, and the one on its way */
  slots?: number;
  want?: (at: number | null) => number[];
  wanted?: Set<number>;
  coming?: number;
}

/** The pieces a windowed source needs from `at` (null: the playhead), soonest first. */
type Want = (at: number | null, piece: number, most: number) => number[];

// AP-05: a file whose floats would pass this is held WINDOW_SECONDS at a time, the pieces that play in the next
// AHEAD_SECONDS wherever in the file they lie
const WINDOW_ABOVE_BYTES = 512 * 2 ** 20;
const WINDOW_SECONDS = 240;
const AHEAD_SECONDS = 150;
const streams = new WeakMap<AudioWorkletNode, Map<string, StreamCtl>>();

/**
 * Moves a streamed source's fill to `frame`: the piece holding it and the next go first, then the rest ahead of it,
 * then the rest behind; resolves when those two pieces are written (at once when they are). Null when not streamed. A
 * windowed source is filled for the session from `at` on instead.
 */
function focusStream(node: AudioWorkletNode, mediaId: string, frame: number, at: number | null): Promise<void> | null {
  const ctl = streams.get(node)?.get(mediaId);
  if (!ctl) return null;
  const first = Math.floor(Math.max(0, Math.min(frame, ctl.total - 1)) / ctl.chunk) * ctl.chunk;
  const need = [first, first + ctl.chunk].filter((s) => s < ctl.total);
  if (ctl.slots) {
    refill(ctl, at);
    const soon = need.filter((s) => ctl.wanted?.has(s));
    return soon.every((s) => ctl.filled.has(s)) ? Promise.resolve() : awaitPieces(ctl, mediaId, soon);
  }
  const rest = ctl.queue.filter((s) => !need.includes(s));
  ctl.queue = [...need.filter((s) => !ctl.filled.has(s)), ...rest.filter((s) => s > first), ...rest.filter((s) => s < first)];
  if (need.every((s) => ctl.filled.has(s))) return Promise.resolve();
  return awaitPieces(ctl, mediaId, need);
}

/** issue #56: waits for pieces, starting the fetching again when it had stopped (a piece that failed, or a queue that
 *  ran out), so nothing waits on pieces no one is fetching; a fetch that fails ends the wait with its reason. */
function awaitPieces(ctl: StreamCtl, mediaId: string, need: number[]): Promise<void> {
  const waiting = new Promise<void>((resolve, reject) => ctl.waiters.push({ need, resolve, reject }));
  if (!ctl.running && ctl.fetchAt) void pump(ctl, mediaId, ctl.fetchAt);
  return waiting;
}

/** AP-05: queues the pieces a windowed source lacks for the session from `at` on, soonest first; the ones it holds and
 *  no longer needs stay until a new piece takes their place. */
function refill(ctl: StreamCtl, at: number | null): void {
  const wanted = ctl.want?.(at) ?? [];
  ctl.wanted = new Set(wanted);
  ctl.queue = wanted.filter((s) => !ctl.filled.has(s) && s !== ctl.coming);
}

/** Fetches a streamed source's queued pieces one at a time, releasing waiters as their pieces land (and all of them if it stops). */
async function pump(ctl: StreamCtl, mediaId: string, fetchAt: (start: number) => Promise<boolean>): Promise<void> {
  if (ctl.running) return;
  ctl.running = true;
  let failed: Error | null = null;
  while (ctl.queue.length) {
    const s = ctl.queue.shift() as number;
    if (ctl.filled.has(s)) continue;
    let held = false;
    ctl.coming = s;
    try {
      held = await fetchAt(s);
    } catch (err) {
      console.warn(`formwav: streaming ${mediaId} stopped at frame ${s}:`, err);
      failed = err instanceof Error ? err : new Error(String(err));
      break;
    } finally {
      ctl.coming = undefined;
    }
    if (!held) continue;
    ctl.filled.add(s);
    ctl.waiters = ctl.waiters.filter((w) => (w.need.every((n) => ctl.filled.has(n)) ? (w.resolve(), false) : true));
  }
  ctl.running = false;
  // issue #56: a piece that could not be fetched fails the plays waiting on it with the reason
  for (const w of ctl.waiters) {
    if (failed && !w.need.every((n) => ctl.filled.has(n))) w.reject(failed);
    else w.resolve();
  }
  ctl.waiters = [];
}

/**
 * A long file played before it has all arrived: the core allocates it silent at full length and 2 s pieces are
 * written into it (each a short copy on the audio thread), the two at `from` first; it counts as loaded once those
 * two are in, and play and seek refocus the fill on the playhead. With `wait` every piece is written first.
 */
async function streamInto(node: AudioWorkletNode, sources: Map<string, number>, mediaId: string, nextId: () => number, info: StreamInfo, wait: boolean, want?: Want): Promise<void> {
  const id = nextId();
  // AP-05: a file whose floats would pass WINDOW_ABOVE_BYTES is held in part, the pieces about to play
  const windowed = info.frames * info.channels * 4 > WINDOW_ABOVE_BYTES;
  const window = windowed ? WINDOW_SECONDS * info.rate : 0;
  const chunk = info.rate * 2;
  const reply = await request(node, { type: "alloc", id, rate: info.rate, channels: info.channels, frames: info.frames, ...(windowed ? { window, piece: chunk } : {}) }, (r) => r.type === "loaded" && r.id === id);
  if (reply.type === "loaded" && reply.frames < 0) throw new Error("the audio core could not hold this file");
  const ctl: StreamCtl = { chunk, total: info.frames, queue: [], filled: new Set(), waiters: [], running: false };
  if (windowed) {
    const slots = Math.floor(window / chunk);
    ctl.slots = slots;
    ctl.want = (at) => want?.(at, chunk, slots) ?? [];
  } else for (let s = 0; s < info.frames; s += chunk) ctl.queue.push(s);
  let byMedia = streams.get(node);
  if (!byMedia) streams.set(node, (byMedia = new Map()));
  byMedia.set(mediaId, ctl);
  streamProgress.set(mediaId, [0, info.frames]);
  let filled = 0;
  const fetchAt = async (start: number) => {
    const res = await fetch(`/api/media/${mediaId}/pcm?start=${start}&frames=${chunk}`);
    if (!res.ok) {
      // issue #56: the engine's own reason (a format it does not read, say) rather than the status alone
      const detail = await res
        .json()
        .then((j: { detail?: unknown }) => (typeof j.detail === "string" ? j.detail : ""))
        .catch(() => "");
      throw new Error(detail ? `the engine could not read this file's audio: ${detail}` : `audio request answered ${res.status}`);
    }
    const data = new Float32Array(await res.arrayBuffer());
    if (ctl.slots && ctl.filled.size >= ctl.slots) {
      const spare = ctl.wanted?.has(start) ? [...ctl.filled].find((s) => !ctl.wanted?.has(s)) : undefined;
      if (spare === undefined) return false;
      ctl.filled.delete(spare);
      send(node, { type: "release", id, offset: spare });
    }
    send(node, { type: "write", id, offset: start, data }, [data.buffer]);
    filled += data.length / Math.max(1, info.channels);
    streamProgress.set(mediaId, [filled, info.frames]);
    return true;
  };
  const ready = focusStream(node, mediaId, info.from, null);
  const filling = pump(ctl, mediaId, fetchAt);
  ctl.fetchAt = fetchAt;
  if (wait && !windowed) void ready?.catch(() => undefined);
  if (windowed && !wait) {
    // AP-05: twice a second the pieces the playhead comes to next are fetched
    const timer = setInterval(() => {
      if (streams.get(node)?.get(mediaId) !== ctl) return clearInterval(timer);
      refill(ctl, null);
      void pump(ctl, mediaId, fetchAt);
    }, 500);
  }
  await (wait && !windowed ? filling : ready);
  sources.set(mediaId, id);
}

/** Refocuses every streamed source a clip plays at `position` on that frame; resolves when their pieces there are in. */
function focusAll(node: AudioWorkletNode, doc: SessionDoc, position: number): Promise<unknown> {
  const waits: Promise<void>[] = [];
  for (const track of doc.tracks)
    for (const clip of track.clips)
      if (position >= clip.start && position < clip.start + clip.length) {
        const ready = focusStream(node, playedMedia(doc, clip), clip.sourceIn + (position - clip.start), position);
        if (ready) waits.push(ready);
      }
  return Promise.all(waits);
}

/** The stream description of a media from the session: its size, and the frame a clip of it plays at `position`, else 0. */
function streamInfo(doc: SessionDoc, mediaId: string, position: number): StreamInfo | undefined {
  const media = doc.media[mediaId];
  if (!media || !media.frames || media.sampleRate !== doc.sampleRate) return undefined;
  let from = 0;
  for (const track of doc.tracks)
    for (const clip of track.clips)
      if (playedMedia(doc, clip) === mediaId && position >= clip.start && position < clip.start + clip.length) from = clip.sourceIn + (position - clip.start);
  return { frames: media.frames, channels: media.channels || 1, rate: media.sampleRate, from };
}

async function loadInto(node: AudioWorkletNode, sources: Map<string, number>, mediaId: string, nextId: () => number, info?: StreamInfo, wait = false, want?: Want): Promise<void> {
  if (sources.has(mediaId)) return;
  if ((node as unknown) instanceof NativeNode) {
    const id = nextId();
    await (node as unknown as NativeNode).loadSource(id, mediaId);
    sources.set(mediaId, id);
    return;
  }
  if (info && info.frames > 60 * info.rate) return streamInto(node, sources, mediaId, nextId, info, wait, want);
  const res = await fetch(`/api/media/${mediaId}/audio`);
  if (!res.ok) throw new Error(`audio request answered ${res.status}`);
  const bytes = await res.arrayBuffer();
  const id = nextId();
  const reply = await request(node, { type: "load", id, bytes }, (r) => r.type === "loaded" && r.id === id, [bytes]);
  if (reply.type === "loaded" && reply.frames < 0) throw new Error("the audio core could not decode this file");
  sources.set(mediaId, id);
}

/** Where a playback stands: the session sample `position` plays at `at` on the page's clock (performance.now()), and
 *  `heard` as frame `frame` of the audio context (-1 with native output, which plays outside it). It goes on by `pace`
 *  session samples a frame (0 while unknown), `speed` times as fast as at normal speed. */
export interface PlayClock {
  position: number;
  at: number;
  frame: number;
  heard: number;
  pace: number;
  speed: number;
}
const CLOCK_REPORTS = 48;
const CLOCK_MS = 2500;

/** AU-22: where playback goes on this machine: the output device ("" the system default), its rate (0 the session's)
 *  and the device channels the player's left and right go to (counted from 0). */
export interface OutputChoice {
  deviceId: string;
  rate: number;
  map: [number, number];
}
const OUTPUT_KEY = "formwav.output";
const OUTPUT_RATES = new Set([0, 44100, 48000, 88200, 96000]);
export function loadOutput(): OutputChoice {
  try {
    const raw = JSON.parse(localStorage.getItem(OUTPUT_KEY) ?? "{}") as Partial<OutputChoice>;
    const map: [number, number] = Array.isArray(raw.map) && raw.map.length === 2 && raw.map.every((c) => Number.isInteger(c) && c >= 0 && c < 32) ? [raw.map[0], raw.map[1]] : [0, 1];
    return { deviceId: typeof raw.deviceId === "string" ? raw.deviceId : "", rate: OUTPUT_RATES.has(Number(raw.rate)) ? Number(raw.rate) : 0, map };
  } catch {
    return { deviceId: "", rate: 0, map: [0, 1] };
  }
}
/** Sends a context to an output device; a device that has gone leaves it on the default rather than failing play. */
async function setSink(ctx: AudioContext, deviceId: string): Promise<void> {
  const sinkable = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
  try {
    await sinkable.setSinkId?.(deviceId);
  } catch {
    await sinkable.setSinkId?.("").catch(() => undefined);
  }
}

async function makeNode(ctx: BaseAudioContext, core: ArrayBuffer): Promise<AudioWorkletNode> {
  const device = nativeChoice();
  if (device !== null) return (await NativeNode.open(ctx.sampleRate, device)) as unknown as AudioWorkletNode;
  await ctx.audioWorklet.addModule(workletUrl);
  const node = new AudioWorkletNode(ctx, "formwav-player", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  node.connect(ctx.destination);
  const bytes = core.slice(0);
  const reply = await request(node, { type: "init", bytes }, (r) => r.type === "ready" || r.type === "error", [bytes]);
  if (reply.type === "error") throw new Error(`the audio core failed to start: ${reply.message}`);
  return node;
}

export class Player {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private module: Promise<ArrayBuffer> | null = null;
  private sources = new Map<string, number>();
  private counter = 0;
  private lastPlan: ClipPlan = { clips: [], end: 0, skipped: 0, buses: [], masterDb: 0, processors: [], processorTracks: [], panLaw: 0 };
  private pending = new Map<string, Promise<void>>();

  constructor(private readonly engine: Engine) {
    engine.subscribe("document", (doc) => {
      if (this.node) {
        this.sendPlan(this.node, doc);
        this.sendPatch(this.node, doc.synth ?? DEFAULT_SYNTH);
      }
      this.prefetch(doc);
    });
  }

  private patchSent = "";

  private liveSent = "";
  private liveWanted: { kind: InstrumentKind; values?: Record<string, number> } | undefined;

  /** S14: the live instrument follows a note track's subtractive or drum synth; any other instrument, or no track,
   *  plays the session's synth. */
  useLiveInstrument(inst: Instrument | undefined): void {
    this.liveWanted = inst && isInstrumentKind(inst.kind) ? (inst as { kind: InstrumentKind; values?: Record<string, number> }) : undefined;
    this.liveSampler = inst?.kind === "sampler" && (inst.zones?.length || inst.media) ? inst : undefined;
    this.livePlugin = inst?.kind === "plugin" ? { id: inst.id, state: inst.state } : undefined;
    if (this.node) this.sendLive(this.node);
  }

  private livePlugin: { id: string; state?: string } | undefined;
  private liveSocket: WebSocket | null = null;
  private liveSocketReady: Promise<WebSocket | null> | null = null;

  /** v2.39.0: the engine's own output for a plug-in instrument played live while the page plays in the browser (the
   *  page cannot run a VST3, CLAP, LV2 or AU instrument); opened once and kept while one is played. */
  private openLiveSocket(): Promise<WebSocket | null> {
    if (this.liveSocketReady) return this.liveSocketReady;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}/api/audio/live`);
    this.liveSocket = ws;
    ws.addEventListener("message", (e: MessageEvent) => {
      try {
        const reply = JSON.parse(String(e.data)) as { type?: string; message?: string };
        if (reply.type === "error") window.dispatchEvent(new CustomEvent("fw-plugin-error", { detail: reply.message ?? "" }));
      } catch {
        /* not a reply */
      }
    });
    this.liveSocketReady = new Promise((resolve) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "open", rate: this.ctx?.sampleRate ?? 48000 }));
        resolve(ws);
      }, { once: true });
      ws.addEventListener("error", () => resolve(null), { once: true });
      ws.addEventListener("close", () => {
        if (this.liveSocket === ws) {
          this.liveSocket = null;
          this.liveSocketReady = null;
        }
      }, { once: true });
    });
    return this.liveSocketReady;
  }

  private closeLiveSocket(): void {
    const ws = this.liveSocket;
    this.liveSocket = null;
    this.liveSocketReady = null;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "live-plugin-off" }));
    ws?.close();
  }

  /** Where a live message goes: the engine's live socket while a plug-in instrument plays beside the browser's output,
   *  else the player's node (the worklet, or the engine's native output, which forwards it). */
  private sendLiveMessage(node: AudioWorkletNode, msg: WorkletMessage | { type: string; [key: string]: unknown }): void {
    if (this.livePlugin && !((node as unknown) instanceof NativeNode)) {
      const ws = this.liveSocket;
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      return;
    }
    send(node, msg as WorkletMessage);
  }

  private liveSampler: Extract<Instrument, { kind: "sampler" }> | undefined;

  /** v2.39.0: a Sampler track played live: its zones (or its one sample, with the attack and release its clips render
   *  with) over the media loaded into the player, so a keyboard sounds as the clip will. */
  private async sendSampler(node: AudioWorkletNode, s: Extract<Instrument, { kind: "sampler" }>): Promise<void> {
    const zoned = !!s.zones?.length;
    const zones: SamplerZone[] = zoned ? (s.zones ?? []) : [{ media: s.media, root: s.root, lo: 0, hi: 127, velLo: 0, velHi: 127 }];
    const [attack, release] = zoned ? [s.attack ?? 0.002, s.release ?? 0.3] : [0.002, 0.1];
    const key = JSON.stringify(["sampler", zones, attack, release]);
    if (key === this.liveSent) return;
    this.liveSent = key;
    if ((node as unknown) instanceof NativeNode) return;
    const ids = [...new Set(zones.map((z) => z.media))].filter(Boolean);
    try {
      await Promise.all(ids.map((id) => loadInto(node, this.sources, id, this.nextId)));
    } catch {
      return;
    }
    if (this.liveSent !== key || this.node !== node) return;
    const out = zones.flatMap((z) => {
      const source = this.sources.get(z.media);
      return source === undefined ? [] : [{ source, values: zoneValues(z) }];
    });
    send(node, { type: "live-sampler", zones: out, attack, release });
  }

  private sendLive(node: AudioWorkletNode): void {
    const plugin = this.livePlugin;
    const native = (node as unknown) instanceof NativeNode;
    if (plugin) {
      const key = JSON.stringify(["plugin", plugin.id, plugin.state ?? "", native]);
      if (key === this.liveSent) return;
      this.liveSent = key;
      const msg = { type: "live-plugin", id: plugin.id, ...(plugin.state ? { state: plugin.state } : {}) };
      if (native) send(node, msg as unknown as WorkletMessage);
      else void this.openLiveSocket().then((ws) => ws?.send(JSON.stringify(msg)));
      return;
    }
    if (this.liveSocket) this.closeLiveSocket();
    if (native && this.liveSent.startsWith('["plugin"')) send(node, { type: "live-plugin-off" } as unknown as WorkletMessage);
    if (this.liveSampler) {
      void this.sendSampler(node, this.liveSampler);
      return;
    }
    const inst = this.liveWanted;
    if (!inst) {
      if (this.liveSent) {
        this.liveSent = "";
        this.patchSent = "";
        this.sendPatch(node, this.engine.get("document").synth ?? DEFAULT_SYNTH);
      }
      return;
    }
    const values = instrumentValues(inst.kind, inst.values);
    const key = JSON.stringify([inst.kind, values]);
    if (key === this.liveSent) return;
    this.liveSent = key;
    send(node, { type: "live-instrument", kind: INSTRUMENT_CODES[inst.kind], values });
  }

  private sendPatch(node: AudioWorkletNode, patch: SynthPatch): void {
    if (this.liveSent) return;
    const p = cleanSynth(patch);
    const key = JSON.stringify(p);
    if (key === this.patchSent) return;
    this.patchSent = key;
    send(node, { type: "live-patch", wave: ["sine", "triangle", "saw", "square"].indexOf(p.wave), attack: p.attack, decay: p.decay, sustain: p.sustain, release: p.release, gain: 0.25, cutoff: p.cutoff, resonance: p.resonance });
  }

  /** The live instrument heard through a patch before it is committed (a knob being dragged); the session's own patch
   *  returns with the next document change or a call with it. */
  async setLivePatch(patch: SynthPatch): Promise<void> {
    const node = await this.ensure();
    this.liveWanted = undefined;
    this.liveSampler = undefined;
    if (this.livePlugin) {
      this.livePlugin = undefined;
      if ((node as unknown) instanceof NativeNode) send(node, { type: "live-plugin-off" } as unknown as WorkletMessage);
      else this.closeLiveSocket();
    }
    this.liveSent = "";
    this.sendPatch(node, patch);
  }

  private lastIntegrated = Number.NEGATIVE_INFINITY;
  private levelListeners = new Set<(left: number, right: number, tracks: number[], loudness: number[] | null, buses: number[], correlation: number | null) => void>();

  /** Master peaks, per-track peaks as [left, right] pairs in the document's track order, [M, S, I] loudness in LUFS (null on stop), and per-bus peak pairs in the document's bus order. */
  onOutputLevel(listener: (left: number, right: number, tracks: number[], loudness: number[] | null, buses: number[], correlation: number | null) => void): void {
    this.levelListeners.add(listener);
  }

  private surroundListeners = new Set<(peaks: number[] | null) => void>();

  /** PT-38, AA-11: the 5.1 bus's six peaks (L R C LFE Ls Rs) while it plays folded, null otherwise. */
  onSurroundLevel(listener: (peaks: number[] | null) => void): void {
    this.surroundListeners.add(listener);
  }

  private emitLevel(left: number, right: number, tracks: number[], loudness: number[] | null, buses: number[] = [], correlation: number | null = null): void {
    for (const listener of this.levelListeners) listener(left, right, tracks, loudness, buses, correlation);
  }

  get skipped(): number {
    return this.lastPlan.skipped;
  }

  private core(): Promise<ArrayBuffer> {
    if (!this.module) {
      this.module = fetch(CORE_URL).then((res) => {
        if (!res.ok) throw new Error(`the audio core is missing (${res.status}); run ./formwav_oc_install (build_macos_app builds it too)`);
        return res.arrayBuffer();
      });
      this.module.catch(() => (this.module = null));
    }
    return this.module;
  }

  private nextId = (): number => ++this.counter;

  private load(node: AudioWorkletNode, mediaId: string): Promise<void> {
    let loading = this.pending.get(mediaId);
    if (!loading) {
      // AP-05: a windowed source keeps filling with what the session plays next of it
      const want: Want = (at, piece, most) => {
        const doc = this.engine.get("document");
        return wantedPieces(doc, mediaId, at ?? this.engine.get("transport").positionSamples, AHEAD_SECONDS * doc.sampleRate, piece, most);
      };
      loading = loadInto(node, this.sources, mediaId, this.nextId, streamInfo(this.engine.get("document"), mediaId, this.engine.get("transport").positionSamples), false, want);
      this.pending.set(mediaId, loading);
      loading.catch(() => this.pending.delete(mediaId));
    }
    return loading;
  }

  private prefetch(doc: SessionDoc): void {
    const missing = Object.keys(doc.media).filter((id) => !this.pending.has(id));
    if (!missing.length || !doc.tracks.length) return;
    this.ensure()
      .then((node) => Promise.all(missing.map((id) => this.load(node, id))))
      .then(() => {
        if (this.node) this.sendPlan(this.node, this.engine.get("document"));
      })
      .catch(() => undefined);
  }

  // v2.41.0: note clips played as MIDI: each one's notes (after its sustain and its track's MIDI effects) and its
  // track's instrument given to the core as a note source of its own, sent again only when they change
  private noteSources = new Map<string, { id: number; sig: string }>();
  private syncNoteSources(node: AudioWorkletNode, doc: SessionDoc): void {
    const keep = new Set<string>();
    const bpm = doc.tempo?.bpm ?? 120;
    const own = cleanSynth(doc.synth ?? DEFAULT_SYNTH);
    const synth = [["sine", "triangle", "saw", "square"].indexOf(own.wave), own.attack, own.decay, own.sustain, own.release, 0.25, own.cutoff, own.resonance];
    for (const t of doc.tracks) {
      if (!playsAsMidi(t.instrument)) continue;
      for (const c of t.clips) {
        if (!c.notes) continue;
        const rate = doc.media[c.mediaId]?.sampleRate ?? doc.sampleRate;
        if (rate !== doc.sampleRate) continue;
        const heard = applyMidiFx(applySustain(c.notes, c.controllers), t.midiFx, rate, bpm);
        const frames = Math.max(1, c.sourceIn + c.length);
        const inst = t.instrument;
        const kind = inst && isInstrumentKind(inst.kind) ? INSTRUMENT_CODES[inst.kind] : 0;
        const values = inst && isInstrumentKind(inst.kind) ? instrumentValues(inst.kind, (inst as { values?: Record<string, number> }).values) : synth;
        const notes = heard.flatMap((n) => [n.at, n.at + n.length, n.pitch, n.velocity]);
        // v2.42.0: a plug-in instrument (native output only) named with its state; the engine starts it in its helper
        const plugin = inst?.kind === "plugin" ? { plugin: inst.id, ...(inst.state ? { state: inst.state } : {}) } : {};
        const sig = JSON.stringify([frames, kind, values, notes, plugin]);
        keep.add(c.id);
        const had = this.noteSources.get(c.id);
        const id = had?.id ?? this.nextId();
        this.sources.set(`note:${c.id}`, id);
        if (had?.sig === sig) continue;
        this.noteSources.set(c.id, { id, sig });
        send(node, { type: "note-source", id, frames, kind, values, notes, ...plugin } as WorkletMessage);
      }
    }
    for (const [clipId, ns] of this.noteSources) {
      if (keep.has(clipId)) continue;
      send(node, { type: "note-source-off", id: ns.id });
      this.noteSources.delete(clipId);
      this.sources.delete(`note:${clipId}`);
    }
  }

  private sendPlan(node: AudioWorkletNode, doc: SessionDoc): void {
    this.syncNoteSources(node, doc);
    this.lastPlan = planClips(doc, this.sources);
    heardBuses = this.lastPlan.busIds ?? new Map();
    const loop = doc.loop?.enabled && doc.loop.end > doc.loop.start ? doc.loop : null;
    const processors = [...this.lastPlan.processors];
    send(node, { type: "clips", clips: this.lastPlan.clips, end: this.open || loop ? 0 : this.lastPlan.end, buses: this.lastPlan.buses, masterDb: this.lastPlan.masterDb, masterPoints: this.lastPlan.masterPoints, masterFx: flatStages(doc.masterFx, processors), processors, panLaw: this.lastPlan.panLaw, timeTrack: doc.timeTrack?.length ? doc.timeTrack.flatMap((p) => [p.at, p.speed]) : undefined, timeTrackLog: doc.timeTrackLog === true, places: this.lastPlan.places, busPlaces: this.lastPlan.busPlaces, fold: this.lastPlan.fold, surroundFormat: this.lastPlan.surroundFormat, plugins: this.lastPlan.plugins });
    send(node, { type: "loop", start: loop?.start ?? 0, end: loop?.end ?? 0 });
  }

  private latestPosition: Extract<WorkletReply, { type: "position" }> | null = null;
  private positionTimer: ReturnType<typeof setTimeout> | null = null;

  private idleQuiet: ReturnType<typeof setTimeout> | null = null;

  private handlePosition(reply: Extract<WorkletReply, { type: "position" }>): void {
    this.engine.setTransport({ positionSamples: reply.position });
    this.lastIntegrated = reply.loudness[2];
    if (this.engine.get("transport").playing) {
      const gains = this.lastPlan.meterGains;
      const tracks = gains ? reply.trackPeaks.map((p, i) => p * (gains[i >> 1] ?? 1)) : reply.trackPeaks;
      this.emitLevel(reply.peakLeft, reply.peakRight, tracks, reply.loudness, reply.busPeaks, reply.correlation ?? null);
    }
    else {
      // AU-37: the live instrument played with the transport stopped, measured by the core's idle render; the
      // worklet reports only while it sounds, so the meter falls to silence a moment after its last report
      this.emitLevel(reply.peakLeft, reply.peakRight, [], [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, reply.loudness[2]]);
      if (this.idleQuiet !== null) clearTimeout(this.idleQuiet);
      this.idleQuiet = setTimeout(() => {
        this.idleQuiet = null;
        if (!this.engine.get("transport").playing) this.emitLevel(0, 0, [], [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, this.lastIntegrated]);
      }, 200);
    }
    const n = reply.surroundPeaks?.length ?? 0;
    const six = this.engine.get("transport").playing && n >= 2 && n <= 16 ? reply.surroundPeaks ?? null : null;
    for (const listener of this.surroundListeners) listener(six);
    // each track processor's gain reduction while playing, by the track and its place in the chain; none when stopped
    const playing = this.engine.get("transport").playing;
    const reductions = new Map<string, number>();
    (reply.reductions ?? []).forEach((db, k) => {
      const owner = this.lastPlan.processorTracks[k];
      if (owner && playing) reductions.set(`${owner.trackId}:${owner.fx}`, db);
    });
    for (const listener of this.reductionListeners) listener(reductions);
  }

  private reductionListeners = new Set<(byInsert: ReadonlyMap<string, number>) => void>();

  /** Each track processor's gain reduction in dB as it plays, keyed "trackId:fxIndex" (empty when stopped). */
  onReductions(listener: (byInsert: ReadonlyMap<string, number>) => void): void {
    this.reductionListeners.add(listener);
  }

  private onReply = (e: MessageEvent<WorkletReply>): void => {
    const reply = e.data;
    if (reply.type === "position") {
      this.markClock(reply);
      this.latestPosition = reply;
      if (this.positionTimer === null) {
        this.positionTimer = setTimeout(() => {
          this.positionTimer = null;
          const latest = this.latestPosition;
          this.latestPosition = null;
          if (latest) this.handlePosition(latest);
        }, 16);
      }
    }
    else if (reply.type === "ended") {
      this.engine.setTransport({ positionSamples: reply.position, playing: false });
      this.emitLevel(0, 0, [], [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, this.lastIntegrated]);
    }
    // S17: native output could not make a track's hosted plug-in (the track plays without it); the Inspector says so
    else if (reply.type === "plugin-error") window.dispatchEvent(new CustomEvent("fw-plugin-error", { detail: reply.message }));
  };

  private clockWait: { best: PlayClock | null; left: number; done: () => void } | null = null;

  /** Where the running playback stands against the clocks a recording has, from its next reports; null when none comes. */
  clock(): Promise<PlayClock | null> {
    this.clockWait?.done();
    return new Promise((resolve) => {
      const wait = {
        best: null as PlayClock | null,
        left: CLOCK_REPORTS,
        done: () => {
          clearTimeout(timer);
          if (this.clockWait === wait) this.clockWait = null;
          resolve(wait.best);
        },
      };
      const timer = setTimeout(wait.done, CLOCK_MS);
      this.clockWait = wait;
    });
  }

  /** A report reaches the page late, never early, so the one that puts the playback's start earliest is the truest. */
  private markClock(reply: Extract<WorkletReply, { type: "position" }>): void {
    const wait = this.clockWait;
    if (!wait || !reply.playing) return;
    const position = reply.heard ?? reply.position;
    const at = performance.now();
    const began = (c: { position: number; at: number }) => c.at - (c.position / ((this.sessionRate || 48000) * this.speed)) * 1000;
    const frame = reply.frame ?? -1;
    if (!wait.best) wait.best = { position, at, frame, heard: position, pace: 0, speed: this.speed };
    else {
      const best = wait.best;
      if (began({ position, at }) < began(best)) Object.assign(best, { position, at });
      if (!best.pace && best.frame >= 0 && frame > best.frame && position > best.heard) best.pace = (position - best.heard) / (frame - best.frame);
    }
    if (--wait.left <= 0) wait.done();
  }

  private starting: Promise<AudioWorkletNode> | null = null;

  // AU-22: the output device, rate and channel map chosen on this machine, the routing node they make, and the rate
  // of the session the context serves
  private output: OutputChoice = loadOutput();
  private outputTap: AudioNode | null = null;
  private sessionRate = 0;

  /** The output as chosen: device id ("" the system default), rate (0 the session's) and channel map. */
  get outputChoice(): OutputChoice {
    return { ...this.output, map: [...this.output.map] as [number, number] };
  }

  /** The last node before the device (the channel map's merger, or the player itself), for meters and checks. */
  get outputNode(): AudioNode | null {
    return this.outputTap ?? this.node;
  }

  /** The player's two channels to the device's channels as mapped ([left's, right's], counted from 0). */
  private route(): void {
    const ctx = this.ctx;
    const node = this.node;
    if (!ctx || !node || !(node instanceof AudioWorkletNode)) return;
    node.disconnect();
    if (this.tapNode && this.tapNode.context === ctx) node.connect(this.tapNode);
    try {
      this.outputTap?.disconnect();
    } catch {
      // the previous output's context has closed
    }
    this.outputTap = null;
    const [l, r] = this.output.map;
    if (l === 0 && r === 1) {
      node.connect(ctx.destination);
      return;
    }
    const channels = Math.max(2, Math.min(ctx.destination.maxChannelCount, Math.max(l, r) + 1));
    ctx.destination.channelCount = channels;
    ctx.destination.channelCountMode = "explicit";
    ctx.destination.channelInterpretation = "discrete";
    const split = ctx.createChannelSplitter(2);
    const merge = ctx.createChannelMerger(channels);
    node.connect(split);
    split.connect(merge, 0, Math.min(l, channels - 1));
    split.connect(merge, 1, Math.min(r, channels - 1));
    merge.connect(ctx.destination);
    this.outputTap = merge;
  }

  /** Sets the output device, rate or channel map, kept on this machine; the device and map apply at once, a new rate
   *  rebuilds the output for the next play. */
  async setOutput(next: Partial<OutputChoice>): Promise<void> {
    const before = this.output;
    this.output = { ...before, ...next, map: [...(next.map ?? before.map)] as [number, number] };
    try {
      localStorage.setItem(OUTPUT_KEY, JSON.stringify(this.output));
    } catch {
      // storage refused: the choice lasts for this visit
    }
    if (!this.ctx) return;
    if (this.output.rate !== before.rate) {
      await this.resetOutput();
      return;
    }
    if (this.output.deviceId !== before.deviceId) await setSink(this.ctx, this.output.deviceId);
    if (this.output.map.join() !== before.map.join()) this.route();
  }

  /** Drops the current output (worklet or native) so the next play builds the one now chosen; the session is untouched. */
  async resetOutput(): Promise<void> {
    if (this.node) send(this.node, { type: "stop" });
    if ((this.node as unknown) instanceof NativeNode) (this.node as unknown as NativeNode).close();
    if (this.ctx) await this.ctx.close();
    if (this.node) streams.delete(this.node);
    this.ctx = null;
    this.node = null;
    setPluginNotes(false);
    this.sources.clear();
    this.noteSources.clear();
    this.pending.clear();
  }

  private ensure(): Promise<AudioWorkletNode> {
    const rate = this.engine.get("document").sampleRate;
    // AU-22: the context runs at the chosen output rate, or the session's; a session at another rate rebuilds it
    if (this.ctx && this.node && this.ctx.sampleRate === (this.output.rate || rate) && this.sessionRate === rate) return Promise.resolve(this.node);
    if (!this.starting) {
      this.starting = this.start(rate).finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async start(rate: number): Promise<AudioWorkletNode> {
    if (this.ctx) {
      await this.ctx.close();
      if (this.node) streams.delete(this.node);
      this.ctx = null;
      this.node = null;
      this.sources.clear();
      this.noteSources.clear();
      this.pending.clear();
    }
    // AU-22: the output device and its rate as chosen on this machine (the session's rate unless one is chosen)
    const ctx = new AudioContext({ sampleRate: this.output.rate || rate, latencyHint: "interactive" });
    if (this.output.deviceId) await setSink(ctx, this.output.deviceId);
    const node = await makeNode(ctx, await this.core());
    node.port.addEventListener("message", this.onReply);
    this.ctx = ctx;
    this.node = node;
    setPluginNotes((node as unknown) instanceof NativeNode);
    this.sessionRate = rate;
    this.route();
    if (ctx.sampleRate !== rate) send(node, { type: "rate-ratio", value: rate / ctx.sampleRate });
    if (this.speed !== 1) send(node, { type: "speed", value: this.speed });
    this.patchSent = "";
    this.sendPatch(node, this.engine.get("document").synth ?? DEFAULT_SYNTH);
    return node;
  }

  private speed = 1;

  /** Play-at-speed (varispeed): 0.25 to 4 times, pitch following speed; playback only, exports unchanged. */
  setSpeed(value: number): void {
    this.speed = Math.min(4, Math.max(0.25, value));
    if (this.node) send(this.node, { type: "speed", value: this.speed });
  }

  private open = false;
  private playSeq = 0;
  private playLoading = false;

  /** AU-37: a note on the live instrument (velocity 0 ends it), heard whether the transport runs or not; the audio
   *  graph is started if this is the first sound, as play starts it. */
  async liveNote(pitch: number, velocity: number): Promise<void> {
    const node = await this.ensure();
    await resumeAudio(this.ctx, node);
    this.sendLive(node);
    if (this.livePlugin && !((node as unknown) instanceof NativeNode)) await this.openLiveSocket();
    this.sendLiveMessage(node, { type: "live-note", pitch: Math.max(0, Math.min(127, Math.round(pitch))), velocity: Math.max(0, Math.min(127, Math.round(velocity))) });
  }

  /** AP-05: the audio core's memory in bytes (null before it runs), so a long file's bound can be measured. */
  async coreMemory(): Promise<number | null> {
    if (!this.node) return null;
    const reply = await request(this.node, { type: "stats" }, (r) => r.type === "stats");
    return reply.type === "stats" ? reply.bytes : null;
  }

  /** Releases every live note (a panic, or the input going away). */
  liveAllOff(): void {
    if (this.node) this.sendLiveMessage(this.node, { type: "live-all-off" });
  }

  /** P1: the live instrument's pitch bend in semitones (0 is none), as a keyboard's bend wheel sets it. */
  liveBend(semitones: number): void {
    if (this.node && Number.isFinite(semitones)) this.sendLiveMessage(this.node, { type: "live-bend", semitones });
  }

  /** P1: the live instrument's mod wheel, 0 to 1, heard as vibrato. */
  liveModulation(depth: number): void {
    if (this.node && Number.isFinite(depth)) this.sendLiveMessage(this.node, { type: "live-modulation", depth: Math.max(0, Math.min(1, depth)) });
  }

  /** `before` runs in the same turn as the start, just ahead of it: a recorder it starts misses nothing that plays. */
  async play(open = false, before?: () => void): Promise<void> {
    const seq = ++this.playSeq;
    this.playLoading = true;
    try {
      this.open = open;
      const node = await this.ensure();
      await resumeAudio(this.ctx, node);
      if (seq !== this.playSeq) return;
      const doc = this.engine.get("document");
      await Promise.all(Object.keys(doc.media).map((id) => this.load(node, id)));
      if (seq !== this.playSeq) return;
      this.sendPlan(node, this.engine.get("document"));
      // The loop rule: with looping on, playback that starts outside the loop starts at its beginning (it had
      // played straight past the loop from a playhead after its end). Recording's open playback keeps its pre-roll.
      let at = this.engine.get("transport").positionSamples;
      const loop = doc.loop;
      if (!open && loop?.enabled && loop.end > loop.start && (at < loop.start || at >= loop.end)) {
        at = loop.start;
        this.engine.setTransport({ positionSamples: at });
      }
      await focusAll(node, doc, at);
      if (seq !== this.playSeq) return;
      before?.();
      send(node, { type: "seek", position: at });
      send(node, { type: "play" });
      this.engine.setTransport({ playing: true });
    } finally {
      if (seq === this.playSeq) this.playLoading = false;
    }
  }

  stop(): void {
    this.playSeq++;
    this.playLoading = false;
    this.open = false;
    this.clockWait?.done();
    if (this.node) send(this.node, { type: "stop" });
    this.emitLevel(0, 0, [], null);
    this.engine.setTransport({ playing: false });
  }

  private tapNode: AnalyserNode | null = null;
  /** RX-43's live view: an analyser on the player's output, made on the current audio context and fed by the current
   * node (a fresh one whenever the context has been rebuilt); null before the player opens, or when the output is
   * native (no browser node to tap). */
  analyser(): AnalyserNode | null {
    const node = this.node as unknown as AudioNode | null;
    if (!this.ctx || !node || typeof node.connect !== "function") return null;
    if (!this.tapNode || this.tapNode.context !== this.ctx) {
      this.tapNode = this.ctx.createAnalyser();
      this.tapNode.smoothingTimeConstant = 0.6;
      node.connect(this.tapNode);
    }
    return this.tapNode;
  }

  async context(): Promise<AudioContext> {
    await this.ensure();
    if (!this.ctx) throw new Error("the audio context did not start");
    return this.ctx;
  }

  toggle(): Promise<void> {
    if (this.engine.get("transport").playing || this.playLoading) {
      this.stop();
      return Promise.resolve();
    }
    return this.play();
  }

  seek(position: number): void {
    if (this.node) void focusAll(this.node, this.engine.get("document"), position);
    const at = Math.max(0, Math.round(position));
    this.engine.setTransport({ positionSamples: at });
    if (this.node) send(this.node, { type: "seek", position: at });
  }

  async bounce(): Promise<Float32Array[]> {
    const doc = this.engine.get("document");
    const sources = new Map<string, number>();
    let counter = 0;
    const end = planClips(doc, new Map(Object.keys(doc.media).map((id) => [id, 0]))).end;
    // AU-36: under a time track the session plays for the integral of 1 / speed, so the offline render is that long
    // (a slowed session would otherwise be cut off at its unwarped length)
    const timeTrack = doc.timeTrack?.length ? doc.timeTrack.flatMap((p) => [p.at, p.speed]) : undefined;
    const length = Math.max(1, Math.ceil(timeTrackLength(end, timeTrack ? doc.timeTrack : undefined, doc.timeTrackLog === true)) + (timeTrack ? 128 : 0));
    const ctx = new OfflineAudioContext({ numberOfChannels: 2, length, sampleRate: doc.sampleRate });
    const node = await makeNode(ctx, await this.core());
    await Promise.all(Object.keys(doc.media).map((id) => loadInto(node, sources, id, () => ++counter, streamInfo(doc, id, 0), true, (at, piece, most) => wantedPieces(doc, id, at ?? 0, AHEAD_SECONDS * doc.sampleRate, piece, most))));
    const plan = planClips(doc, sources);
    const processors = [...plan.processors];
    send(node, { type: "clips", clips: plan.clips, end: plan.end, buses: plan.buses, masterDb: plan.masterDb, masterPoints: plan.masterPoints, masterFx: flatStages(doc.masterFx, processors), processors, panLaw: plan.panLaw, timeTrack, timeTrackLog: doc.timeTrackLog === true, places: plan.places, busPlaces: plan.busPlaces, fold: plan.fold, surroundFormat: plan.surroundFormat, plugins: plan.plugins });
    send(node, { type: "play" });
    await request(node, { type: "seek", position: 0 }, (r) => r.type === "position");
    const rendered = await ctx.startRendering();
    return [rendered.getChannelData(0), rendered.getChannelData(1)];
  }
}
