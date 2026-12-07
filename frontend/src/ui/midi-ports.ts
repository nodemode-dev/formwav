/**
 * P2: MIDI outputs, through Web MIDI where the page has it and through the engine where it has not (the desktop app's
 * WebKit): listed by name, written with a time on performance.now's clock so a scheduler can send a little ahead.
 * Through the engine, the messages of one task go together in one request, each with its delay from now, and the
 * core's own thread sends each when it is due.
 */

type Access = { outputs: Map<string, { name?: string | null; id: string; send(data: number[], timestamp?: number): void; clear?: () => void }> };

let access: Promise<Access | null> | null = null;

function web(): Promise<Access | null> {
  if (!access) {
    const ask = (navigator as Navigator & { requestMIDIAccess?: () => Promise<Access> }).requestMIDIAccess;
    access = typeof ask === "function" ? ask.call(navigator).catch(() => null) : Promise.resolve(null);
  }
  return access;
}

const nameOf = (o: { name?: string | null; id: string }) => o.name || o.id;

/** The MIDI outputs by name; empty when there is no MIDI here. */
export async function midiOutputs(): Promise<string[]> {
  const a = await web();
  if (a) return [...a.outputs.values()].map(nameOf);
  try {
    const res = await fetch("/api/midi/outputs");
    return res.ok ? ((await res.json()) as { devices: string[] }).devices : [];
  } catch {
    return [];
  }
}

type Batch = { messages: [number, number[]][]; clear: boolean; at: number };
const batches = new Map<string, Batch>();
let flushQueued = false;

function flush(): void {
  flushQueued = false;
  const now = performance.now();
  for (const [device, b] of batches) {
    void fetch("/api/midi/out", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device, clear: b.clear, messages: b.messages.map(([when, bytes]) => [Math.max(0, when - now), bytes]) }),
    }).catch(() => undefined);
  }
  batches.clear();
}

function viaEngine(device: string, bytes: number[] | null, when: number, clear: boolean): void {
  const b = batches.get(device) ?? { messages: [], clear: false, at: performance.now() };
  if (clear) {
    b.clear = true;
    b.messages = [];
  }
  if (bytes) b.messages.push([when, bytes]);
  batches.set(device, b);
  if (!flushQueued) {
    flushQueued = true;
    queueMicrotask(flush);
  }
}

/** Sends `bytes` to `device` at `when` on performance.now's clock (now, or a time passed, sends at once). Calls keep
 *  their order. */
export function sendMidi(device: string, bytes: number[], when = 0): void {
  void web().then((a) => {
    if (!a) return viaEngine(device, bytes, when, false);
    const out = [...a.outputs.values()].find((o) => nameOf(o) === device);
    try {
      out?.send(bytes, when > performance.now() ? when : undefined);
    } catch {
      // a message the device refused: nothing to undo
    }
  });
}

/** Drops what still waits to be sent to `device` (a stop or a seek), before any message sent after this call. */
export function clearMidi(device: string): void {
  void web().then((a) => {
    if (!a) return viaEngine(device, null, 0, true);
    [...a.outputs.values()].find((o) => nameOf(o) === device)?.clear?.();
  });
}
