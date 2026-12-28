import type { Engine, TransportState } from "../engine";
import type { MediaRef } from "../engine/document";
import type { PlayClock, Player } from "../audio/player";
import { leftRecordings, startMonitoring, startRecording, takeFile, type Recording, type Take, startNativeRecordings } from "../audio/recorder";
import { inputsHidden, missingInput, onMonitorChanged, refreshInputs, trackChannels, trackInput, trackMonitor, inputDevices } from "./inputs";
import { importFile } from "../io/media-client";
import { setText } from "../vendor/nodemode/dom-stable";
import { addRecordingTrack, armedTrack, armedTracks, recordingTrack, setRecordingTrack } from "./arm";
import { punchEnabled } from "./grid";
import { midiTakeHeld } from "./midi-input";
import { holdPageWhile } from "./reload-guard";

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type Dispatchable = Parameters<Engine["dispatch"]>[0];

/** One track's take on its way into the session: stopped, then stored, then placed, each step done once. */
interface Held {
  trackId: string | null;
  rec: Recording;
  take: Take | null;
  media: MediaRef | null;
  name: string;
}

/** A recording's takes and all that placing them needs, in samples of the session. */
interface Job {
  held: Held[];
  /** where playback began with the recording */
  from: number;
  rate: number;
  /** the latency compensation, in milliseconds */
  latency: number;
  clock: Promise<PlayClock | null>;
  punch: { start: number; end: number } | null;
  lead: number | null;
  loop: { start: number; end: number } | null;
  /** the context frame of the first take that has one, which the others are set against when there is no clock */
  first: number | null;
  why: string;
  detail: string;
}

let held: () => boolean = () => false;
export const takeHeld = (): boolean => held();

export function mountRecord(host: HTMLElement, engine: Engine, player: Player): void {
  const record = host.querySelector<HTMLButtonElement>('.fw-tbtn[data-action="record"]');
  const stop = host.querySelector<HTMLButtonElement>('.fw-tbtn[data-action="stop"]');
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  const transport = host.querySelector<HTMLElement>(".fw-transport");
  const latencyField = host.querySelector<HTMLInputElement>("[data-latency]");
  const LATENCY_KEY = "formwav.recordLatencyMs";
  const latencyMs = (): number => Math.min(500, Math.max(0, Number(latencyField?.value) || 0));
  try {
    const saved = localStorage.getItem(LATENCY_KEY);
    if (latencyField && saved !== null && latencyField.value !== saved) latencyField.value = saved;
  } catch {
    latencyField?.setAttribute("data-storage", "none");
  }
  latencyField?.addEventListener("change", () => {
    if (latencyField.value !== String(latencyMs())) latencyField.value = String(latencyMs());
    try {
      localStorage.setItem(LATENCY_KEY, latencyField.value);
    } catch {
      latencyField.setAttribute("data-storage", "none");
    }
  });
  // Punch and roll, lead-in recording (AU-19): recording rolls this long before the punch point, or before the
  // playhead, so the performer hears the lead-in; only what follows that point is kept
  const prerollField = host.querySelector<HTMLInputElement>("[data-preroll]");
  const PREROLL_KEY = "formwav.prerollSeconds";
  const prerollSeconds = (): number => Math.min(10, Math.max(0, Number(prerollField?.value) || 0));
  try {
    const saved = localStorage.getItem(PREROLL_KEY);
    if (prerollField && saved !== null && prerollField.value !== saved) prerollField.value = saved;
  } catch {
    prerollField?.setAttribute("data-storage", "none");
  }
  // PLAN_v13 S13, post-roll: a punch keeps rolling this long after its out point (the take is cut at the out point)
  const postrollField = host.querySelector<HTMLInputElement>("[data-postroll]");
  const POSTROLL_KEY = "formwav.postrollSeconds";
  const postrollSeconds = (): number => Math.min(10, Math.max(0, Number(postrollField?.value) || 0));
  try {
    const saved = localStorage.getItem(POSTROLL_KEY);
    if (postrollField && saved !== null && postrollField.value !== saved) postrollField.value = saved;
  } catch {
    postrollField?.setAttribute("data-storage", "none");
  }
  postrollField?.addEventListener("change", () => {
    if (postrollField.value !== String(postrollSeconds())) postrollField.value = String(postrollSeconds());
    try {
      localStorage.setItem(POSTROLL_KEY, postrollField.value);
    } catch {
      postrollField.setAttribute("data-storage", "none");
    }
  });
  prerollField?.addEventListener("change", () => {
    if (prerollField.value !== String(prerollSeconds())) prerollField.value = String(prerollSeconds());
    try {
      localStorage.setItem(PREROLL_KEY, prerollField.value);
    } catch {
      prerollField.setAttribute("data-storage", "none");
    }
  });

  const meter = document.createElement("div");
  meter.className = "fw-meter";
  meter.setAttribute("role", "meter");
  meter.setAttribute("aria-label", "Input level");
  meter.setAttribute("aria-valuemin", "0");
  meter.setAttribute("aria-valuemax", "1");
  meter.setAttribute("aria-valuenow", "0");
  const bar = document.createElement("div");
  bar.className = "fw-meter-bar";
  meter.append(bar);
  const label = document.createElement("span");
  label.className = "fw-meter-label";
  label.textContent = "In";
  transport?.append(label, meter);

  let lastScale = "";
  let lastNow = "0";
  const showLevel = (peak: number) => {
    const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    const v = Math.max(0, Math.min(1, (db + 60) / 60));
    const scale = `scaleX(${v.toFixed(3)})`;
    if (scale !== lastScale) {
      lastScale = scale;
      bar.style.transform = scale;
    }
    const now = v.toFixed(1);
    if (now !== lastNow) {
      lastNow = now;
      meter.setAttribute("aria-valuenow", now);
    }
    const target = recordingTrack();
    if (target) {
      for (const laneBar of host.querySelectorAll<HTMLElement>(`.fw-lane[data-key="${target}"] .fw-lane-meter .fw-out-bar`)) {
        if (laneBar.style.transform !== scale) laneBar.style.transform = scale;
      }
    }
  };
  showLevel(0);

  const supported = typeof navigator.mediaDevices?.getUserMedia === "function";
  if (record) {
    if (supported) record.disabled = false;
    else record.title = "Recording needs microphone access, which this browser does not offer";
  }

  /** An extra armed track's input level, drawn on its own lane meter. */
  const laneLevel = (trackId: string) => (peak: number) => {
    const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    const scale = `scaleX(${Math.max(0, Math.min(1, (db + 60) / 60)).toFixed(3)})`;
    for (const laneBar of host.querySelectorAll<HTMLElement>(`.fw-lane[data-key="${trackId}"] .fw-lane-meter .fw-out-bar`)) {
      if (laneBar.style.transform !== scale) laneBar.style.transform = scale;
    }
  };
  let active: Recording | null = null;
  let extras: { trackId: string; rec: Recording }[] = [];
  // AU-21: before a take, Monitor input on the armed track passes its input through on its own (no take), stopped
  // when monitoring is turned off or a take starts (the take then monitors through its own input)
  let preview: { stop: () => void; node: AudioWorkletNode } | null = null;
  const debug = window as unknown as { __formwav?: Record<string, unknown> };
  const stopPreview = () => {
    preview?.stop();
    preview = null;
    if (debug.__formwav) debug.__formwav.monitor = null;
  };
  onMonitorChanged((trackId, on) => {
    if (active && trackId === armedTrack()) active.setMonitor(on);
    for (const x of extras) if (x.trackId === trackId) x.rec.setMonitor(on);
    if (active || trackId !== armedTrack()) return;
    stopPreview();
    if (!on) return;
    const missing = missingInput(trackId);
    if (missing && inputDevices().length && (missing.native || !inputsHidden())) {
      setText(notice, `${missing.name} is not connected: connect it, or choose another input for ${engine.get("document").tracks.find((t) => t.id === trackId)?.name ?? ""}`);
      return;
    }
    void startMonitoring(player, trackInput(trackId))
      .then((p) => {
        preview = p;
        if (debug.__formwav) debug.__formwav.monitor = p;
      })
      .catch(() => undefined);
  });
  let punchRange: { start: number; end: number } | null = null;
  /** With a pre-roll and no punch or loop range: the frame where the kept take begins (the playhead at Record). */
  let leadIn: number | null = null;
  let onTheFly = false;
  let loopRange: { start: number; end: number } | null = null;
  let lastPosition = 0;

  /** Whether an edit-locked clip of an armed track lies in the range a take is to replace. */
  const lockedIn = (range: { start: number; end: number }): boolean =>
    engine.get("document").tracks.some((t) => armedTracks().includes(t.id) && t.clips.some((c) => c.lock === "edit" && c.start < range.end && c.start + c.length > range.start));

  /** Why the armed tracks cannot record from the inputs they are set to; null when every one is there. */
  const absentInput = async (): Promise<string | null> => {
    const gone = () => armedTracks().find((id) => missingInput(id));
    const first = gone();
    if (!first) return null;
    const browser = !missingInput(first)?.native;
    await refreshInputs(browser && (!inputDevices().some((d) => !d.native) || inputsHidden()));
    const id = gone();
    const missing = id ? missingInput(id) : null;
    if (!missing) return null;
    if (!missing.native && inputsHidden()) throw new DOMException("", "NotAllowedError");
    return `${missing.name} is not connected: connect it, or choose another input for ${engine.get("document").tracks.find((t) => t.id === id)?.name ?? ""}`;
  };
  let busy = false;
  let takes = 0;
  /** Where the playback that a take started began (0 for one on the fly), and it set against the recorders' clocks. */
  let rolledFrom = 0;
  let clock: Promise<PlayClock | null> = Promise.resolve(null);
  /** A take asked to end while it was still starting ends once it has started. */
  let starting = false;
  const endings: { why: string; detail: string }[] = [];
  const end = (why = "", detail = "") => {
    if (starting) endings.push({ why, detail });
    else void finish(why, detail);
  };
  held = () => active !== null || busy || kept !== null || midiTakeHeld();
  holdPageWhile(takeHeld);

  const begin = async () => {
    busy = true;
    starting = true;
    endings.length = 0;
    const opened: Recording[] = [];
    try {
      setText(notice, "Waiting for the microphone");
      const absent = await absentInput();
      if (absent) {
        setText(notice, absent);
        return;
      }
      const doc = engine.get("document");
      const armed = doc.tracks.find((t) => t.id === armedTrack());
      setRecordingTrack(armed?.id ?? null);
      const position = engine.get("transport").positionSamples;
      // PLAN_v13 S13: Record pressed while playing punches in on the fly: playback goes on untouched (no seek, no
      // pre-roll, no punch range) and the take starts where the playhead is when capture actually begins
      onTheFly = engine.get("transport").playing;
      punchRange = !onTheFly && punchEnabled() && armed && doc.loop && doc.loop.end > Math.max(doc.loop.start, position) ? { start: doc.loop.start, end: doc.loop.end } : null;
      loopRange = !onTheFly && !punchRange && doc.loop?.enabled && doc.loop.end > Math.max(doc.loop.start, position) ? { start: doc.loop.start, end: doc.loop.end } : null;
      const replaced = punchRange ?? loopRange;
      if (replaced && lockedIn(replaced)) {
        punchRange = null;
        loopRange = null;
        setRecordingTrack(null);
        setText(notice, "A locked clip is in the way: Clip > Edit lock or Time lock unlocks it");
        return;
      }
      // the roll: playback and capture start the pre-roll before the punch point (or the playhead); the take keeps
      // only the punch range, or with no punch range only what follows the playhead (lead-in recording)
      const roll = onTheFly ? 0 : Math.round(prerollSeconds() * doc.sampleRate);
      const recordAt = punchRange ? punchRange.start : position;
      const rollFrom = roll > 0 ? Math.max(0, recordAt - roll) : position;
      leadIn = roll > 0 && !punchRange && !loopRange ? recordAt : null;
      // startRecording plays from the player's current position and only labels the take with the one it is given:
      // the player must be at the roll point first, or the label and the audio disagree
      if (rollFrom !== position) player.seek(rollFrom);
      lastPosition = rollFrom;
      rolledFrom = onTheFly ? 0 : rollFrom;
      stopPreview();
      // Tracks on an interface the engine captures in full (native inputs) record through the engine, one take per
      // interface; the rest through the browser as before
      const natives = armedTracks().filter((id) => trackInput(id).startsWith("native:"));
      const nativeRecs = natives.length
        ? await startNativeRecordings(
            player,
            rollFrom,
            natives.map((id) => {
              const device = trackInput(id).slice("native:".length);
              return { trackId: id, device, channels: trackChannels(id) ?? [0], name: doc.tracks.find((t) => t.id === id)?.name ?? "", width: inputDevices().find((d) => d.id === trackInput(id))?.channels };
            }),
            !!armed && natives.includes(armed.id) && !onTheFly,
            doc.sampleRate,
            end,
          )
        : new Map<string, Recording>();
      opened.push(...nativeRecs.values());
      const primaryNative = armed ? nativeRecs.get(armed.id) : undefined;
      active = primaryNative ?? await startRecording(player, rollFrom, showLevel, armed ? trackInput(armed.id) : "", armed ? trackMonitor(armed.id) : false, !onTheFly, armed ? trackChannels(armed.id) : null, end);
      if (!primaryNative) opened.push(active);
      clock = player.clock();
      if (onTheFly) active = { ...active, startPosition: engine.get("transport").positionSamples };
      const missed: string[] = [];
      for (const id of armedTracks().slice(1)) {
        const track = doc.tracks.find((t) => t.id === id);
        if (!track) continue;
        try {
          const rec = nativeRecs.get(id) ?? await startRecording(player, rollFrom, laneLevel(id), trackInput(id), trackMonitor(id), false, trackChannels(id), end);
          if (!nativeRecs.has(id)) opened.push(rec);
          extras.push({ trackId: id, rec });
          addRecordingTrack(id);
        } catch {
          missed.push(track.name);
        }
      }
      engine.setTransport({ recording: true });
      const seconds = (s: number) => (s / doc.sampleRate).toFixed(3);
      const more = extras.length ? ` and ${extras.length} more track${extras.length === 1 ? "" : "s"}` : "";
      const skipped = missed.length ? `; ${missed.join(", ")} could not open ${missed.length === 1 ? "its" : "their"} input` : "";
      setText(
        notice,
        (punchRange && armed
          ? `Punching in ${seconds(punchRange.start)} to ${seconds(punchRange.end)} s on ${armed.name}${more}`
          : loopRange
            ? `Loop recording ${seconds(loopRange.start)} to ${seconds(loopRange.end)} s${armed ? ` on ${armed.name}${more}` : ""}: each pass is a take`
            : armed
              ? `Recording into ${armed.name}${more}`
              : punchEnabled()
                ? "Recording (arm a track to punch in)"
                : "Recording") + skipped,
      );
    } catch (err) {
      active = null;
      for (const rec of opened) void rec.discard().catch(() => undefined);
      extras = [];
      if (opened.length && !onTheFly) player.stop();
      punchRange = null;
      onTheFly = false;
      setRecordingTrack(null);
      const refused = err instanceof DOMException && err.name === "NotAllowedError";
      setText(notice, refused ? "Microphone access was refused" : `Could not start recording: ${reason(err)}`);
    } finally {
      busy = false;
      starting = false;
      if (endings.length && active) void finish(endings[0].why, endings[0].detail);
    }
  };

  /** Ends the take. `why` is what ended it when that was not the person. */
  const finish = async (why = "", detail = "") => {
    const current = active;
    if (!current || busy) return;
    active = null;
    const all = [{ trackId: recordingTrack(), rec: current }, ...extras];
    extras = [];
    busy = true;
    engine.setTransport({ recording: false });
    // a punch made on the fly ends on the fly: playback goes on
    if (!onTheFly) player.stop();
    onTheFly = false;
    setText(notice, all.length > 1 ? `Saving ${all.length} takes` : "Saving take");
    const rate = engine.get("document").sampleRate;
    const job: Job = { held: all.map((x) => ({ ...x, take: null, media: null, name: "" })), from: rolledFrom, rate, latency: latencyMs(), clock, punch: punchRange, lead: leadIn, loop: loopRange, first: null, why, detail };
    punchRange = null;
    leadIn = null;
    loopRange = null;
    await settle(job);
  };

  /** The session sample a take's first sample was played against, by the clocks when they are known. */
  const beganAt = (t: Take, rec: Recording, job: Job, at: PlayClock | null): number => {
    const frame = t.startFrame ?? -1;
    const ratio = t.sampleRate / job.rate;
    if (at && at.frame >= 0 && frame >= 0) return Math.round(at.heard - (at.frame - frame) * (at.pace || at.speed / ratio));
    if (at && typeof t.began === "number") return Math.round(at.position + ((t.began - at.at) / 1000) * job.rate * at.speed);
    return rec.startPosition + (job.first !== null && frame >= 0 ? Math.round((frame - job.first) / ratio) : 0);
  };

  /** One take stored and its clip added to `commands`; a string says why there is nothing to place. Everything here is
   *  in samples of the session, a take's own frames only where its file is cut. */
  const place = async (h: Held, job: Job, at: PlayClock | null, commands: Dispatchable[]): Promise<string | { name: string; passes: number }> => {
    const t = h.take as Take;
    if (!t.frames) return "Nothing was recorded";
    const { punch, lead, loop } = job;
    const target = h.trackId;
    const ratio = t.sampleRate / job.rate;
    const lag = Math.round((job.latency / 1000) * job.rate);
    const began = beganAt(t, h.rec, job, at);
    const early = Math.max(0, job.from - began);
    const start = began + early;
    const drop = Math.max(0, lag - start);
    const origin = start - lag + drop;
    const skip = early + drop;
    const frames = Math.floor(t.frames / ratio) - skip;
    if (frames <= 0) return "The take is shorter than the latency compensation; nothing was recorded";
    let from = 0;
    let to = frames;
    if (punch && target) {
      from = Math.max(0, punch.start - origin);
      to = Math.min(frames, punch.end - origin);
      if (to <= from) return "Stopped before the punch range; nothing was recorded";
    } else if (lead !== null) {
      // lead-in recording: the pre-roll was heard, not kept; the take begins at the playhead where Record was pressed
      from = Math.max(0, lead - origin);
      if (from >= frames) return "Stopped during the pre-roll; nothing was recorded";
    }
    h.name ||= t.media?.name ?? `Take ${++takes}.wav`;
    h.media ??= t.media ?? (await store(takeFile(t, h.name, Math.round((skip + from) * ratio), Math.min(t.frames, Math.round((skip + to) * ratio)))));
    // a take the engine captured is stored whole, a page's from where it is kept
    const base = t.media ? skip + from : 0;
    let place = origin + from;
    let clip: { sourceIn: number; length: number; takes?: number[]; take?: number } = { sourceIn: base, length: to - from };
    let passes = 0;
    if (!punch && loop) {
      const length = loop.end - loop.start;
      const first = origin <= loop.start ? loop.start - origin : loop.end - origin;
      const offsets: number[] = [];
      for (let o = first; o + length <= frames; o += length) offsets.push(base + o);
      passes = offsets.length;
      if (passes) {
        clip = { sourceIn: offsets[passes - 1], length, takes: offsets, take: passes - 1 };
        place = loop.start;
      }
    }
    if ((punch || passes) && target) commands.push({ type: "clear-range", trackId: target, start: place, end: place + clip.length, ripple: false });
    commands.push({ type: "import-media", media: h.media, at: place, trackId: target ?? undefined, clip });
    return { name: h.name, passes };
  };

  const store = (file: File): Promise<MediaRef> =>
    importFile(file, engine.get("document").sampleRate, true).catch((err: unknown) => {
      throw err instanceof TypeError ? new Error("the engine did not answer") : err;
    });

  /** Every take of a recording stopped, stored and placed in one step; one that could not be stored stays held. */
  const settle = async (job: Job) => {
    busy = true;
    kept = null;
    const failures = new Map<Held, string>();
    try {
      await Promise.all(
        job.held.map(async (h) => {
          try {
            h.take ??= await h.rec.stop();
          } catch (err) {
            failures.set(h, reason(err));
          }
        }),
      );
      showLevel(0);
      for (const h of job.held.slice(1)) if (h.trackId) laneLevel(h.trackId)(0);
      job.first ??= job.held.map((h) => h.take?.startFrame ?? -1).find((f) => f >= 0) ?? null;
      const at = await job.clock;
      const commands: Dispatchable[] = [];
      const placed: { name: string; passes: number }[] = [];
      const empty: { trackId: string | null; why: string }[] = [];
      for (const h of job.held) {
        if (failures.has(h)) continue;
        try {
          const done = await place(h, job, at, commands);
          if (typeof done === "string") empty.push({ trackId: h.trackId, why: done });
          else placed.push(done);
        } catch (err) {
          failures.set(h, reason(err));
        }
      }
      if (commands.length) engine.dispatch({ type: "batch", commands });
      const nameOf = (id: string | null) => engine.get("document").tracks.find((t) => t.id === id)?.name ?? "";
      const main = placed[0];
      if (failures.size) {
        kept = { ...job, held: job.held.filter((h) => failures.has(h)) };
        problem = failures.values().next().value ?? "";
        setText(notice, `Could not save the take: ${problem}`);
      } else if (job.why) setText(notice, `${job.why}; ${main ? "what was recorded until then is kept" : "nothing was recorded"}`);
      else if (!main) setText(notice, empty[0]?.why ?? "Nothing was recorded");
      else {
        const shifted = job.latency ? ` (shifted ${job.latency} ms earlier for latency)` : "";
        const others = placed.length - 1;
        const more = others ? ` and ${others} more take${others === 1 ? "" : "s"} on their tracks` : "";
        const without = empty.map((e) => `; ${nameOf(e.trackId)}: ${e.why}`).join("");
        setText(
          notice,
          (job.punch && job.held[0].trackId
            ? `Punched in ${main.name}${more}${shifted}`
            : main.passes
              ? `Recorded ${main.passes} take${main.passes === 1 ? "" : "s"} in ${main.name}${more}; the last one plays${shifted}`
              : `Recorded ${main.name}${more}${shifted}`) + without,
        );
      }
      if (job.detail) {
        console.warn("formwav recording:", job.detail);
        // after the shell has copied the notice into its own tooltip
        window.setTimeout(() => notice?.setAttribute("title", job.detail));
      }
    } finally {
      busy = false;
      setRecordingTrack(null);
    }
    if (kept) void askKept();
  };

  let kept: Job | null = null;
  let problem = "";
  let asking = false;

  /** What to do with takes that are not in the session: they stay held until they are stored or let go. */
  const askKept = async () => {
    const job = kept;
    if (!job || asking) return;
    asking = true;
    const inPage = job.held.filter((h) => h.take?.blocks.length);
    const answer = await new Promise<Record<string, unknown> | null>((done) =>
      host.dispatchEvent(
        new CustomEvent("fw-ask", {
          detail: {
            title: "This take is not in the session yet",
            note: `It is held until it is stored; Cancel leaves it held, and Record brings this question back${problem ? `: ${problem}` : ""}`,
            fields: [{ key: "what", label: "Take", value: "place", text: true, options: [["place", "Put it in the session"], ...(inPage.length ? [["file", "Save it as a WAV file"]] : []), ["drop", "Discard it"]] }],
            ok: "Continue",
            done,
          },
        }),
      ),
    );
    asking = false;
    if (kept !== job || busy) return;
    if (answer?.what === "place") await settle(job);
    else if (answer?.what === "file") {
      for (const h of inPage) {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(takeFile(h.take as Take, (h.name ||= `Take ${++takes}.wav`)));
        link.download = h.name;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 600_000);
      }
      setText(notice, "The take was handed over as a WAV file and is still held here; Record brings the question back");
    } else if (answer?.what === "drop") {
      kept = null;
      for (const h of job.held) if (!h.take) void h.rec.discard().catch(() => undefined);
      setText(notice, "The take was discarded");
    }
  };

  void leftRecordings().then((left) => {
    if (!left || kept || active) return;
    const held = [...left.recordings].map(([trackId, rec]) => ({ trackId, rec, take: null, media: null, name: "" }));
    kept = { held, from: left.from, rate: left.rate, latency: latencyMs(), clock: Promise.resolve(null), punch: null, lead: null, loop: null, first: null, why: "", detail: "" };
    setText(notice, "The engine was still recording when this window was loaded again; press Record to place that take");
  });

  const toggle = () => {
    if (busy || !supported) return;
    if (active) void finish();
    else if (kept) void askKept();
    else void begin();
  };

  record?.addEventListener("click", toggle);
  stop?.addEventListener("click", () => {
    if (active) end();
  });
  window.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== "r") return;
    e.preventDefault();
    toggle();
  });
  const renderRecording = (t: TransportState) => {
    const pressed = String(t.recording);
    if (record && record.getAttribute("aria-pressed") !== pressed) record.setAttribute("aria-pressed", pressed);
    const stopEnabled = t.recording || engine.get("document").tracks.length > 0;
    if (stop && stop.disabled === stopEnabled) stop.disabled = !stopEnabled;
  };
  engine.subscribe("transport", renderRecording);
  engine.subscribe("transport", (t) => {
    const range = punchRange;
    if (!active || busy || !range) return;
    const wrapped = t.positionSamples < lastPosition;
    lastPosition = t.positionSamples;
    if (t.positionSamples >= range.end + Math.round(postrollSeconds() * engine.get("document").sampleRate) || wrapped) void finish();
  });
  renderRecording(engine.get("transport"));
}
