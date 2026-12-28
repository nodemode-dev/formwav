declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

export type RecorderMessage = { type: "start" } | { type: "stop" } | { type: "monitor"; on: boolean; level?: number };

export type RecorderReply =
  | { type: "chunk"; channels: Float32Array[] }
  | { type: "level"; peak: number }
  /** the first block has come, `late` frames after the take's start */
  | { type: "began"; late: number }
  | { type: "stopped"; startFrame: number };

/** The AudioWorkletGlobalScope's frame counter, shared by every node in the context. */
declare const currentFrame: number;

const CHUNK_FRAMES = 8192;
const LEVEL_EVERY = 8;

class RecorderProcessor extends AudioWorkletProcessor {
  private recording = false;
  private monitor = false;
  private level = 1;
  private firstFrame = -1;
  private late = 0;
  private buffers: Float32Array[] = [];
  private filled = 0;
  private width = 1;
  private peak = 0;
  private quanta = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<RecorderMessage>) => {
      if (e.data.type === "monitor") {
        this.monitor = e.data.on;
        if (typeof e.data.level === "number" && Number.isFinite(e.data.level)) this.level = Math.max(0, Math.min(4, e.data.level));
        return;
      }
      if (e.data.type === "start") {
        this.recording = true;
        this.firstFrame = -1;
        this.late = 0;
        return;
      }
      this.flush();
      this.recording = false;
      this.reply({ type: "stopped", startFrame: this.firstFrame });
    };
  }

  private reply(message: RecorderReply, transfer: Transferable[] = []): void {
    this.port.postMessage(message, transfer);
  }

  private flush(): void {
    if (!this.filled) return;
    const channels = this.buffers.map((b) => b.subarray(0, this.filled));
    this.reply({ type: "chunk", channels }, this.buffers.map((b) => b.buffer));
    this.buffers = [];
    this.filled = 0;
  }

  /** Time without input, kept as silence so that what comes after it stays in its place. */
  private gap(frames: number): void {
    if (this.filled + frames > CHUNK_FRAMES) this.flush();
    if (!this.buffers.length) this.buffers = Array.from({ length: this.width }, () => new Float32Array(CHUNK_FRAMES));
    this.filled += frames;
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (this.monitor && input && input.length && outputs[0]?.[0]) {
      const out = outputs[0][0];
      out.set(input[0]);
      if (input.length > 1) for (let i = 0; i < out.length; i++) out[i] = (out[i] + (input[1]?.[i] ?? 0)) * 0.5;
      // AU-21's monitor level (linear), 1 by default
      if (this.level !== 1) for (let i = 0; i < out.length; i++) out[i] *= this.level;
    }
    if (!this.recording) return true;
    if (!input || input.length === 0) {
      const quiet = outputs[0]?.[0]?.length ?? 128;
      if (this.firstFrame < 0) this.late += quiet;
      else this.gap(quiet);
      return true;
    }
    if (this.firstFrame < 0) {
      // the input's first block comes some blocks after the start: the take begins at the start, with silence until then
      this.firstFrame = currentFrame - this.late;
      this.reply({ type: "began", late: this.late });
      this.width = input.length;
      for (let left = this.late; left > 0; left -= CHUNK_FRAMES) this.gap(Math.min(left, CHUNK_FRAMES));
    }
    const frames = input[0].length;
    if (this.filled + frames > CHUNK_FRAMES) this.flush();
    if (!this.buffers.length) this.buffers = input.map(() => new Float32Array(CHUNK_FRAMES));
    this.width = this.buffers.length;
    for (let c = 0; c < this.buffers.length; c++) {
      const src = input[c] ?? input[0];
      this.buffers[c].set(src, this.filled);
      for (let i = 0; i < frames; i++) {
        const a = Math.abs(src[i]);
        if (a > this.peak) this.peak = a;
      }
    }
    this.filled += frames;
    if (++this.quanta % LEVEL_EVERY === 0) {
      this.reply({ type: "level", peak: this.peak });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor("formwav-recorder", RecorderProcessor);
