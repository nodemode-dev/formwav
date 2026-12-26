/**
 * Line up by sound: the clips of the other tracks (or the other selected clips) moved to where their sound belongs
 * against the selected clip's track, however far apart they are, and a recorder's drifting clock corrected with new
 * media; one undo step. The engine listens (services/line_up.py) as a job this module polls and can stop; the Clip tab
 * shows its progress and what was found for each clip. Clip > Line up by sound, the palette and the agents run the
 * same command.
 */
import type { Engine } from "../engine";
import type { Clip, Track } from "../engine/document";
import { lineUpCommand, planLineUp, unchanged, type LineUpItem, type LineUpPlan } from "../engine/line-up";
import { setText } from "../vendor/nodemode/dom-stable";
import { commands } from "./commands";
import { mediaSettled } from "./resample";

interface JobView {
  id: string;
  state: "running" | "done" | "cancelled" | "failed";
  phase: "listening" | "correcting" | "finishing";
  progress: number;
  error: string | null;
  items: LineUpItem[];
}

interface Row {
  track: string;
  clip: string;
  parts: string[];
}

interface Outcome {
  text: string;
  moved: number;
  rows: Row[];
  clips: Record<string, unknown>[];
  roomSeconds: number;
}

const POLL_MS = 350;
const MISSES = 8;
const REASONS: Record<string, string> = {
  through: "matched through another clip",
  "loudness-only": "matched by its loudness only, to about 10 ms",
  repeats: "the sound repeats, so the nearest place was taken",
  "weak-match": "no clear match",
  "no-match": "no clear match",
  silent: "there is no sound in it",
  "too-short": "too short to compare",
  unreadable: "its audio could not be read",
};
const STAYS = "left where it is";
const BY_EAR = "check by ear";

async function engineJson<T>(url: string, body?: object): Promise<T> {
  const res = await fetch(url, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const out = (await res.json().catch(() => ({}))) as { detail?: unknown };
  if (!res.ok) throw new Error(typeof out.detail === "string" ? out.detail : `the engine answered ${res.status}`);
  return out as T;
}

export function mountLineUp(host: HTMLElement, engine: Engine): void {
  const panel = host.querySelector<HTMLElement>(".fw-cliptab");
  const go = panel?.querySelector<HTMLButtonElement>("[data-sync]") ?? null;
  const stop = panel?.querySelector<HTMLButtonElement>("[data-sync-cancel]") ?? null;
  const drift = panel?.querySelector<HTMLInputElement>("[data-sync-drift]") ?? null;
  const state = panel?.querySelector<HTMLElement>("[data-sync-state]") ?? null;
  const list = panel?.querySelector<HTMLElement>("[data-sync-list]") ?? null;
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  let selected: string[] = [];
  let running: { id: string | null; stop: boolean } | null = null;

  host.addEventListener("fw-selection", (e) => {
    selected = (e as CustomEvent<string[]>).detail ?? [];
  });

  const clipName = (c: Clip) => c.name ?? (engine.get("document").media[c.mediaId]?.name ?? "").replace(/\.[a-z0-9]+$/i, "");
  const busy = (on: boolean) => {
    if (go) go.disabled = on;
    if (drift) drift.disabled = on;
    if (stop) stop.disabled = !on;
  };
  const show = (rows: Row[]) => {
    if (!list) return;
    while (list.children.length > Math.max(1, rows.length)) list.lastElementChild?.remove();
    const entry = (li: Element, row: Row | null) => {
      const name = li.querySelector(".fw-lineup-name");
      const what = li.querySelector(".fw-lineup-what");
      setText(name, row ? [row.track, row.clip].filter(Boolean).join(" · ") : "");
      const parts = row ? row.parts : ["Each clip's result is listed here"];
      while (what && what.children.length > parts.length) what.lastElementChild?.remove();
      parts.forEach((part, i) => {
        const span = what?.children[i] ?? what?.appendChild(document.createElement("span"));
        setText(span ?? null, part);
      });
    };
    (rows.length ? rows : [null]).forEach((row, i) => {
      let li = list.children[i];
      if (!li) {
        li = document.createElement("li");
        li.innerHTML = `<span class="fw-lineup-name" translate="no"></span><span class="fw-lineup-what"></span>`;
        list.append(li);
      }
      entry(li, row);
    });
  };

  const wait = async (job: JobView, run: { stop: boolean }, count: number): Promise<JobView> => {
    let view = job;
    let asked = false;
    let misses = 0;
    while (view.state === "running") {
      const percent = Math.floor(view.progress * 100);
      setText(state, view.phase === "correcting" ? `Correcting the clock drift: ${percent}%` : `Listening to ${count} clip${count === 1 ? "" : "s"}: ${percent}%`);
      await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
      try {
        if (run.stop && !asked) {
          view = await engineJson<JobView>(`/api/media/sync/jobs/${view.id}/cancel`, {});
          asked = true;
        } else view = await engineJson<JobView>(`/api/media/sync/jobs/${view.id}`);
        misses = 0;
      } catch (err) {
        if (++misses >= MISSES) throw err;
      }
    }
    return view;
  };

  const outcome = (plan: LineUpPlan, items: LineUpItem[]): Outcome => {
    const doc = engine.get("document");
    const rate = doc.sampleRate;
    if (plan.referenceIds.some((id) => !unchanged(doc, plan, id))) throw new Error("The session changed while listening, so nothing moved. Run it again.");
    const live = items.filter((i) => unchanged(doc, plan, i.id));
    const { command, room, noRoom } = lineUpCommand(doc, live.filter((i) => !i.doubtful));
    const at = new Map(doc.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, { track, clip }] as const)));
    if (command && !engine.dispatch(command)) throw new Error("A locked clip is in the way: Clip > Edit lock or Time lock unlocks it");
    const rows: Row[] = [];
    const clips: Record<string, unknown>[] = [];
    let moved = 0;
    let unsure = 0;
    const tell = (track: Track, clip: Clip, parts: string[], more: Record<string, unknown>) => {
      rows.push({ track: track.name, clip: clipName(clip), parts });
      clips.push({ trackId: track.id, clipId: clip.id, track: track.name, clip: clipName(clip), ...more });
    };
    for (const item of items) {
      const hit = at.get(item.id);
      if (!hit) continue;
      const placed = item.matched && live.includes(item) && !noRoom.includes(item.id);
      const why = !live.includes(item) ? "it changed while listening" : noRoom.includes(item.id) ? "no room before the session's start" : (REASONS[item.reason] ?? (placed ? "" : item.say));
      if (!placed) {
        tell(hit.track, hit.clip, [STAYS, why], { linedUp: false, reason: why, confidence: item.confidence });
        continue;
      }
      const by = Math.round(item.offset * 1000) / 1000;
      if (item.doubtful) {
        unsure++;
        const there = by === 0 ? ["already in line", BY_EAR] : [STAYS, BY_EAR, `it may belong ${Math.abs(by).toFixed(3)} s ${by > 0 ? "later" : "earlier"}`];
        tell(hit.track, hit.clip, [...there, ...(why ? [why] : [])], { linedUp: by === 0, checkByEar: true, mayBelongSeconds: Math.round(item.offset * 1e6) / 1e6, confidence: item.confidence, ...(why ? { note: why } : {}) });
        continue;
      }
      moved++;
      const ppm = item.driftPpm ?? 0;
      const slips = Math.abs(ppm) >= 0.05;
      const clock = slips ? [`clock ${Math.abs(ppm).toFixed(1)} ppm ${ppm > 0 ? "fast" : "slow"}`, item.media ? "corrected" : "not corrected"] : item.driftPpm !== null ? ["its clock keeps time"] : [];
      tell(hit.track, hit.clip, [by === 0 ? "already in line" : `moved ${Math.abs(by).toFixed(3)} s ${by > 0 ? "later" : "earlier"}`, ...clock,...(why ? [why] : [])], {
        linedUp: true,
        movedSeconds: Math.round(item.offset * 1e6) / 1e6,
        confidence: item.confidence,
        clockPpm: item.driftPpm,
        clockCorrected: item.media !== null,
        ...(why ? { note: why } : {}),
      });
    }
    for (const { track, clip, why } of plan.left) tell(track, clip, [STAYS, why === "locked" ? "the clip is locked" : "a note clip has no recording to match"], { linedUp: false, reason: why });
    const total = items.length + plan.left.length;
    const found = moved ? `Lined up ${moved} of ${total} clips` : unsure ? "No match was sure enough to move a clip" : "No clip matched this track's sound; nothing moved";
    const text = unsure ? `${found}; to check by ear: ${unsure}` : found;
    return { text: room ? `${text}; everything moved ${(room / rate).toFixed(3)} s later to make room at the start` : text, moved, rows, clips, roomSeconds: room / rate };
  };

  const lineUp = async (clipId: string | undefined, pick: readonly string[], correct: boolean): Promise<Outcome> => {
    if (running) throw new Error("Clips are being lined up already; wait for it, or cancel it in the Clip tab");
    const prepare = () => {
      const plan = clipId ? planLineUp(engine.get("document"), clipId, pick) : null;
      if (!plan) throw new Error("Select a recording on the track the others line up to");
      const count = plan.clips.length - plan.referenceIds.length;
      if (!count) throw new Error("There is no other recording to line up");
      return { plan, count };
    };
    prepare();
    const run = (running = { id: null as string | null, stop: false });
    busy(true);
    show([]);
    try {
      await mediaSettled();
      if (run.stop) throw new Error("Cancelled; nothing moved");
      const { plan, count } = prepare();
      const job = await engineJson<JobView>("/api/media/sync/jobs", { clips: plan.clips, reference: plan.referenceIds, drift: correct });
      run.id = job.id;
      const done = await wait(job, run, count);
      if (done.state === "cancelled") throw new Error("Cancelled; nothing moved");
      if (done.state !== "done") throw new Error(done.error ?? "the engine could not line the clips up");
      const out = outcome(plan, done.items);
      show(out.rows);
      setText(state, out.text);
      setText(notice, out.text);
      return out;
    } catch (err) {
      const words = err instanceof Error ? err.message : String(err);
      setText(state, words);
      setText(notice, words);
      throw err;
    } finally {
      running = null;
      busy(false);
    }
  };

  const reveal = () => host.querySelector<HTMLButtonElement>('.fw-side-tab[data-side="clip"]')?.click();
  const fromWindow = () => void lineUp(selected[0], selected.slice(1), drift?.checked ?? true).catch(() => undefined);
  go?.addEventListener("click", fromWindow);
  stop?.addEventListener("click", () => {
    if (running) running.stop = true;
  });
  show([]);
  busy(false);

  commands.add({
    id: "clip.line-up-by-sound",
    label: "Line up by sound",
    group: "Clip",
    description:
      "Move the recordings of the other tracks to where their sound matches one clip's track, however far apart they are, and correct recorders whose clocks drift (new media, the original kept), in one undo step. Clips that do not match stay where they are and are listed, and so does a clip whose match may be the wrong place: it has checkByEar, and mayBelongSeconds says how far it would go. Answers when it is done, with each clip's move, confidence and clock error in ppm.",
    params: {
      clip: { type: "string", description: "a clip id on the track the others line up to; the selected clip when left out" },
      clips: { type: "array", description: "the ids of the only clips to line up; every recording on the other tracks when left out" },
      drift: { type: "boolean", description: "false leaves every recorder's clock as it is; what the Clip tab's box says when left out" },
    },
    enabled: () => !running && engine.get("document").tracks.length > 1,
    run: async (p) => {
      const chosen = typeof p.clip === "string" ? p.clip : selected[0];
      const only = Array.isArray(p.clips) ? p.clips.map(String) : typeof p.clip === "string" ? [] : selected.slice(1);
      reveal();
      const out = await lineUp(chosen, only, typeof p.drift === "boolean" ? p.drift : (drift?.checked ?? true));
      return { said: out.text, linedUp: out.moved, clips: out.clips, ...(out.roomSeconds ? { sessionMovedLaterSeconds: out.roomSeconds } : {}) };
    },
  });
  commands.add({
    id: "clip.stop-lining-up",
    label: "Stop lining up by sound",
    group: "Clip",
    description: "Cancel Line up by sound while it listens; nothing in the session changes.",
    mutates: false,
    enabled: () => running !== null,
    run: () => {
      if (running) running.stop = true;
      return { stopping: true };
    },
  });
  host.addEventListener("fw-line-up", () => {
    reveal();
    fromWindow();
  });
}
