import type { Engine, MediaRef, SessionDoc } from "../engine";
import { clipMedia } from "../engine/document";
import { resampleMedia } from "../io/media-client";
import { setText } from "../vendor/nodemode/dom-stable";

/** Sessions below this rate are raised to 48 kHz; others keep their rate. */
const LOWEST_SESSION_RATE = 44100;

const targetRate = (doc: SessionDoc) => (doc.sampleRate < LOWEST_SESSION_RATE ? 48000 : doc.sampleRate);

/** Media the clips name (with `everywhere`, those of the other playlists too) that does not match the rate the session
 *  should run at. */
function staleMedia(doc: SessionDoc, rate: number, everywhere = false): MediaRef[] {
  const clips = doc.tracks.flatMap((t) => [...t.clips, ...(everywhere ? (t.playlists ?? []).flatMap((p) => p.clips) : [])]);
  return [...new Set(clips.flatMap(clipMedia))].map((id) => doc.media[id]).filter((m): m is MediaRef => !!m && m.sampleRate !== rate);
}

let converting: Promise<unknown> = Promise.resolve();

/** Settles once no file is being converted to the session's rate, which gives its clips new media. */
export const mediaSettled = (): Promise<unknown> => converting;

/**
 * Keeps every clip audible: files at another sample rate are converted (soxr, in the engine) and swapped in,
 * and a session below 44.1 kHz is raised to 48 kHz with every position scaled, all as one undo step.
 */
export function mountResampleRepair(host: HTMLElement, engine: Engine): void {
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  let running = false;

  const repair = async (doc: SessionDoc) => {
    if (running || doc.tracks.length === 0) return;
    const rate = targetRate(doc);
    if (staleMedia(doc, rate).length === 0 && rate === doc.sampleRate) return;
    const stale = staleMedia(doc, rate, true);
    running = true;
    const khz = (rate / 1000).toFixed(1);
    setText(notice, `Converting ${stale.length} file${stale.length === 1 ? "" : "s"} to ${khz} kHz so every clip plays`);
    try {
      const swaps: { from: string; to: MediaRef }[] = [];
      for (const m of stale) swaps.push({ from: m.id, to: await resampleMedia(m.id, rate) });
      engine.dispatch({ type: "resample-session", sampleRate: rate, swaps });
      setText(notice, `Session at ${khz} kHz: converted ${swaps.length} file${swaps.length === 1 ? "" : "s"}, every clip plays`);
    } catch (err) {
      setText(notice, `Could not convert audio to ${khz} kHz: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
    // Edits made while converting may have added more mismatched media; check once more.
    const now = engine.get("document");
    if (now !== doc && (staleMedia(now, targetRate(now)).length || now.sampleRate < LOWEST_SESSION_RATE)) await repair(now);
  };
  const start = (doc: SessionDoc) => {
    if (!running) converting = repair(doc);
  };

  engine.subscribe("document", start);
  start(engine.get("document"));
}
