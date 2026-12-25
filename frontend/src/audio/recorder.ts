import type { MediaRef } from "../engine/document";
import type { Player } from "./player";
import type { RecorderMessage, RecorderReply } from "./recorder-worklet";
import recorderUrl from "./recorder-worklet.ts?worker&url";

export interface Take {
  sampleRate: number;
  frames: number;
  /** The samples interleaved over `width` channels, in the blocks they came in: a take of hours is never one array. */
  width: number;
  blocks: Float32Array[];
  /** The audio context frame of the first captured sample, for aligning takes recorded together; -1 when nothing was captured. */
  startFrame?: number;
  /** When the first sample was captured on the page's clock (performance.now()), as near as it is known. */
  began?: number | null;
  /** A take the engine captured, already in its store. */
  media?: MediaRef;
}

export interface Recording {
  startPosition: number;
  setMonitor(on: boolean): void;
  /** Ends the take and hands it over; asked again after a failure, it tries again. */
  stop(): Promise<Take>;
  /** Ends it with nothing kept, for a start that failed. */
  discard(): Promise<void>;
}

/** Told when a recording cannot go on: what happened, and the system's own words for it when there are any. */
export type Lost = (what: string, detail?: string) => void;

function interleave(chunk: Float32Array[], width: number): Float32Array {
  const frames = chunk[0]?.length ?? 0;
  const out = new Float32Array(frames * width);
  for (let c = 0; c < width; c++) {
    const src = chunk[Math.min(c, chunk.length - 1)];
    if (src) for (let i = 0; i < frames; i++) out[i * width + c] = src[i];
  }
  return out;
}

function wavHeader(width: number, sampleRate: number, frames: number): ArrayBuffer {
  const dataBytes = frames * width * 4;
  const long = dataBytes + 36 > 0xffffffff;
  const view = new DataView(new ArrayBuffer(long ? 80 : 44));
  let at = 0;
  const text = (s: string) => {
    for (const c of s) view.setUint8(at++, c.charCodeAt(0));
  };
  const u16 = (n: number) => (view.setUint16(at, n, true), (at += 2));
  const u32 = (n: number) => (view.setUint32(at, n, true), (at += 4));
  const u64 = (n: number) => (view.setBigUint64(at, BigInt(n), true), (at += 8));
  text(long ? "RF64" : "RIFF");
  u32(long ? 0xffffffff : 36 + dataBytes);
  text("WAVE");
  if (long) {
    text("ds64");
    u32(28);
    u64(72 + dataBytes);
    u64(dataBytes);
    u64(frames);
    u32(0);
  }
  text("fmt ");
  u32(16);
  u16(3);
  u16(width);
  u32(sampleRate);
  u32(sampleRate * width * 4);
  u16(width * 4);
  u16(32);
  text("data");
  u32(long ? 0xffffffff : dataBytes);
  return view.buffer as ArrayBuffer;
}

/** The frames `from` to `to` of a take as a WAV file, made of the take's own blocks. */
export function takeFile(take: Take, name: string, from = 0, to = take.frames): File {
  const parts: BlobPart[] = [wavHeader(take.width, take.sampleRate, to - from)];
  let at = 0;
  for (const block of take.blocks) {
    const n = block.length / take.width;
    if (at + n > from && at < to) parts.push(block.subarray(Math.max(0, from - at) * take.width, Math.min(n, to - at) * take.width) as Float32Array<ArrayBuffer>);
    at += n;
  }
  return new File(parts, name, { type: "audio/wav" });
}

/**
 * Inputs open for the current take, one stream and one source node per device, shared by every track recording from
 * it: tracks on one device then hear the very same samples, and their capture start frames align them exactly
 * (separate streams of one device each start with their own jitter, up to 2 ms apart). The last user closes it.
 */
const inputs = new Map<string, { stream: MediaStream; source: MediaStreamAudioSourceNode | null; users: number }>();

async function openInput(deviceId: string): Promise<MediaStream> {
  const shared = inputs.get(deviceId);
  if (shared) {
    shared.users++;
    return shared.stream;
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 32 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
  });
  inputs.set(deviceId, { stream, source: null, users: 1 });
  return stream;
}

function closeInput(deviceId: string): void {
  const shared = inputs.get(deviceId);
  if (!shared) return;
  shared.users--;
  if (shared.users > 0) return;
  shared.source?.disconnect();
  for (const track of shared.stream.getTracks()) track.stop();
  inputs.delete(deviceId);
}

/** AU-21's monitor level, linear (1 is unity), for monitoring before and during takes. */
let monitorGain = 1;
const monitorNodes = new Set<AudioWorkletNode>();
export function setMonitorLevel(gain: number): void {
  monitorGain = Math.max(0, Math.min(4, gain));
  for (const node of monitorNodes) node.port.postMessage({ type: "monitor", on: true, level: monitorGain } satisfies RecorderMessage);
}

/** AU-21: the input heard before a take starts: the same input and recorder worklet a take uses, its pass-through on at
 * the monitor level and no take started, until stop(). */
export async function startMonitoring(player: Player, deviceId = ""): Promise<{ stop: () => void; node: AudioWorkletNode }> {
  const stream = await openInput(deviceId);
  try {
    const ctx = await player.context();
    await ctx.audioWorklet.addModule(recorderUrl);
    const channels = Math.min(2, Math.max(1, stream.getAudioTracks()[0]?.getSettings().channelCount ?? 1));
    const shared = inputs.get(deviceId);
    const source = shared?.source && shared.source.context === ctx ? shared.source : ctx.createMediaStreamSource(stream);
    if (shared) shared.source = source;
    const node = new AudioWorkletNode(ctx, "formwav-recorder", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: channels, channelCountMode: "explicit", channelInterpretation: "speakers" });
    source.connect(node);
    node.connect(ctx.destination);
    node.port.postMessage({ type: "monitor", on: true, level: monitorGain } satisfies RecorderMessage);
    monitorNodes.add(node);
    let stopped = false;
    return {
      node,
      stop: () => {
        if (stopped) return;
        stopped = true;
        monitorNodes.delete(node);
        node.port.postMessage({ type: "monitor", on: false } satisfies RecorderMessage);
        try {
          source.disconnect(node);
        } catch {
          // already disconnected
        }
        node.disconnect();
        closeInput(deviceId);
      },
    };
  } catch (err) {
    closeInput(deviceId);
    throw err;
  }
}

export async function startRecording(player: Player, startPosition: number, onLevel: (peak: number) => void, deviceId = "", monitor = false, playAlong = true, pick: number[] | null = null, onLost: Lost = () => undefined): Promise<Recording> {
  const stream = await openInput(deviceId);
  try {
    const ctx = await player.context();
    await ctx.audioWorklet.addModule(recorderUrl);
    const deviceChannels = Math.max(1, stream.getAudioTracks()[0]?.getSettings().channelCount ?? 1);
    const picked = (pick ?? []).filter((c) => c >= 0 && c < deviceChannels);
    const channels = picked.length ? picked.length : Math.min(2, deviceChannels);
    const shared = inputs.get(deviceId);
    const source = shared?.source && shared.source.context === ctx ? shared.source : ctx.createMediaStreamSource(stream);
    if (shared) shared.source = source;
    const node = new AudioWorkletNode(ctx, "formwav-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: channels,
      channelCountMode: "explicit",
      channelInterpretation: picked.length ? "discrete" : "speakers",
    });
    const split = picked.length ? ctx.createChannelSplitter(deviceChannels) : null;
    const feed: AudioNode = split ? ctx.createChannelMerger(picked.length) : source;
    if (split) {
      source.connect(split);
      picked.forEach((c, i) => split.connect(feed, c, i));
    }
    feed.connect(node);
    node.connect(ctx.destination);
    const blocks: Float32Array[] = [];
    let startFrame = -1;
    let began: number | null = null;
    let onStopped: (() => void) | null = null;
    const track = stream.getAudioTracks()[0];
    const ended = () => onLost(track.label ? `The input ${track.label} was disconnected` : "The input was disconnected");
    track?.addEventListener("ended", ended);
    const close = () => {
      track?.removeEventListener("ended", ended);
      if (split) {
        source.disconnect(split);
        feed.disconnect();
      } else source.disconnect(node);
      node.disconnect();
      closeInput(deviceId);
    };
    node.port.onmessage = (e: MessageEvent<RecorderReply>) => {
      const reply = e.data;
      if (reply.type === "chunk") blocks.push(interleave(reply.channels, channels));
      else if (reply.type === "level") onLevel(reply.peak);
      else if (reply.type === "began") began = performance.now() - (reply.late / ctx.sampleRate) * 1000;
      else {
        startFrame = reply.startFrame;
        onStopped?.();
      }
    };
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      node.port.postMessage({ type: "monitor", on: monitor, level: monitorGain } satisfies RecorderMessage);
      node.port.postMessage({ type: "start" } satisfies RecorderMessage);
    };
    if (playAlong) await player.play(true, start);
    start();
    return {
      startPosition,
      setMonitor: (on: boolean) => node.port.postMessage({ type: "monitor", on, level: monitorGain } satisfies RecorderMessage),
      stop: () =>
        new Promise<Take>((resolve) => {
          onStopped = () => {
            close();
            resolve({ sampleRate: ctx.sampleRate, width: channels, blocks, frames: blocks.reduce((n, b) => n + b.length / channels, 0), startFrame, began });
          };
          node.port.postMessage({ type: "stop" } satisfies RecorderMessage);
        }),
      discard: async () => close(),
    };
  } catch (err) {
    closeInput(deviceId);
    throw err;
  }
}


/**
 * Native capture (the engine's /api/audio/record routes): armed tracks whose input is an interface the engine captures
 * in full, all from one interface (the engine records one at a time). Each track gets a Recording of the usual shape:
 * stop() ends the engine's take once and names that track's media in the engine's store, which is placed as it is.
 */
export async function startNativeRecordings(
  player: Player,
  startPosition: number,
  wants: { trackId: string; device: string; channels: number[]; name: string; width?: number }[],
  playAlong: boolean,
  rate: number,
  onLost: Lost = () => undefined,
): Promise<Map<string, Recording>> {
  const { device, width } = wants[0];
  if (wants.some((w) => w.device !== device)) throw new Error("the engine records one interface at a time; give the armed tracks inputs of the same one");
  const started = await askEngine<{ take: string }>("start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device, rate, deviceChannels: width ?? null, tracks: wants.map((w) => ({ trackId: w.trackId, channels: w.channels, name: w.name })), watched: true }),
  });
  const running: EngineTake = { take: started.take, from: startPosition, rate, tracks: wants.map((w) => w.trackId) };
  note(running);
  let ended = false;
  const levels = () => askEngine<{ recording: boolean; captured: number | null; failed: string | null; unwritten: string | null }>(`levels?take=${started.take}`);
  // when the engine captured the take's first sample, on the page's clock: each answer was true at some moment between
  // its question and its arrival, so together they leave a narrow span
  const measure = async (): Promise<number | null> => {
    let earliest = -Infinity;
    let latest = Infinity;
    for (let i = 0; i < 60 && !ended; i++) {
      const asked = performance.now();
      const now = await levels().catch(() => null);
      if (now?.captured) {
        const held = (now.captured / rate) * 1000;
        earliest = Math.max(earliest, asked - held);
        latest = Math.min(latest, performance.now() - held);
      }
      await new Promise((done) => setTimeout(done, i < 20 ? 25 : 200));
    }
    return Number.isFinite(latest) ? (earliest + latest) / 2 : null;
  };
  const began = measure();
  let silent = 0;
  const watch = setInterval(() => {
    levels().then(
      (now) => {
        silent = 0;
        if (ended) return;
        if (now.failed) onLost(`The input ${device} was disconnected`, now.failed);
        else if (now.unwritten) onLost("The disk takes no more of the recording", now.unwritten);
      },
      () => {
        if (++silent >= 3 && !ended) onLost("The engine did not answer");
      },
    );
  }, 1000);
  const recordings = engineRecordings(running, began, () => {
    ended = true;
    clearInterval(watch);
  });
  try {
    if (playAlong) await player.play(true);
  } catch (err) {
    await recordings.get(wants[0].trackId)?.discard().catch(() => undefined);
    throw err;
  }
  return recordings;
}

interface EngineTake {
  take: string;
  from: number;
  rate: number;
  tracks: string[];
}

const RUNNING_KEY = "formwav.engineTake";

/** The engine's running take, kept for this tab, so that a window loaded again can end it and place it. */
function note(take: EngineTake | null): void {
  try {
    if (take) sessionStorage.setItem(RUNNING_KEY, JSON.stringify(take));
    else sessionStorage.removeItem(RUNNING_KEY);
  } catch {
    // storage refused: the engine ends the take by itself once another one starts
  }
}

class EngineRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function askEngine<T>(what: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/audio/record/${what}`, init).catch(() => null);
  if (!res) throw new Error("the engine did not answer");
  const out = (await res.json().catch(() => ({}))) as { detail?: unknown };
  if (!res.ok) throw new EngineRefusal(typeof out.detail === "string" ? out.detail : `the engine answered ${res.status}`, res.status);
  return out as T;
}

function engineRecordings(running: EngineTake, began: Promise<number | null>, onEnd: () => void): Map<string, Recording> {
  let stopping: Promise<Map<string, MediaRef>> | null = null;
  const stopOnce = () => {
    onEnd();
    stopping ??= askEngine<{ takes: { trackId: string; media: MediaRef }[] }>(`stop?take=${running.take}`, { method: "POST" }).then(
      (d) => {
        note(null);
        return new Map(d.takes.map((t) => [t.trackId, t.media]));
      },
      (err) => {
        stopping = null;
        throw err;
      },
    );
    return stopping;
  };
  const discard = async () => {
    onEnd();
    note(null);
    await askEngine(`stop?take=${running.take}&discard=true`, { method: "POST" });
  };
  return new Map(
    running.tracks.map((trackId): [string, Recording] => [
      trackId,
      {
        startPosition: running.from,
        setMonitor: () => undefined, // the interface's own monitoring; the engine does not loop input back
        stop: async () => {
          const media = (await stopOnce()).get(trackId);
          return { sampleRate: media?.sampleRate ?? running.rate, width: media?.channels ?? 1, blocks: [], frames: media?.frames ?? 0, began: await began, media };
        },
        discard,
      },
    ]),
  );
}

/** A take the engine was still recording when this window was loaded again, ended now: its recordings, stopped already
 *  or ready to be asked again; null when there is none. */
export async function leftRecordings(): Promise<{ from: number; rate: number; recordings: Map<string, Recording> } | null> {
  let running: EngineTake;
  try {
    running = JSON.parse(sessionStorage.getItem(RUNNING_KEY) ?? "null") as EngineTake;
  } catch {
    return null;
  }
  if (!running?.take || !Array.isArray(running.tracks) || !running.tracks.length) return null;
  const recordings = engineRecordings(running, Promise.resolve(null), () => undefined);
  try {
    await recordings.get(running.tracks[0])?.stop();
  } catch (err) {
    if (err instanceof EngineRefusal && err.status === 409) {
      note(null);
      return null;
    }
  }
  return { from: running.from, rate: running.rate, recordings };
}
