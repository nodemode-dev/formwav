/**
 * The launch grid of the layouts (layouts.ts): the session's clip launcher drawn large, on the launcher's own state
 * and commands (set-launcher-slot, set-launcher, launch-clip, stop-launched), so it is the same launcher the
 * Sounds tab shows, saved with the session, launched where the quantize choice lands and written into the
 * arrangement as launched repeats.
 *
 * Two ways to draw it:
 *   columns   the centre of the window: a column for each track (then each bus, then the master), a row for each
 *             scene; a track's slot is a cell in its colour, the master's column launches whole scenes; the strips
 *             row (strips.ts) sits under the columns, one strip to a column
 *   rows      beside the lanes: each track's slots as cells at the right of its head, so the rows are the lanes'
 *             own rows and scroll with them; the scenes are numbered (and launched) above them, in the ruler's corner
 *
 * A filled cell launches on a click; its menu (the chevron, or a right-click) chooses another clip or empties it; an
 * empty cell chooses one. Media dragged from the browser onto a cell fills it. A cell whose clip is under the
 * playhead while it plays is lit.
 */
import type { Engine } from "../engine";
import type { LauncherState, SessionDoc } from "../engine/document";
import type { Player } from "../audio/player";
import { launchLanding, QUANTIZE } from "./launcher";
import { commands } from "./commands";
import { openSelect } from "./select-list";
import { patchList, setText } from "../vendor/nodemode/dom-stable";

const DRAG = "application/x-formwav-media";
const MASTER = "__master";
const PLAY = `<svg viewBox="0 0 24 24" width="10" height="10" aria-hidden="true"><path d="M7 5l12 7-12 7z" fill="currentColor"/></svg>`;
const STOP = `<svg viewBox="0 0 24 24" width="9" height="9" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>`;
const CHEVRON = `<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
const PALETTE = ["blue", "violet", "amber", "pink", "slate"];

const state = (doc: SessionDoc): LauncherState => doc.launcher ?? { scenes: 4, slots: {}, quantize: "bar" };
const colorOf = (doc: SessionDoc, trackId: string) => {
  const i = doc.tracks.findIndex((t) => t.id === trackId);
  const c = doc.tracks[i]?.color;
  return c ? `var(--fw-color-${c})` : `var(--fw-color-${PALETTE[Math.max(0, i) % 5]})`;
};
const when = (label: string) => (label === "now" ? "now" : `at ${label}`);
const mediaName = (doc: SessionDoc, id: string | null | undefined) => (id ? (doc.media[id]?.name ?? "").replace(/\.[a-z0-9]+$/i, "") : "");

export interface LaunchGrid {
  /** The centre grid, tracks as columns. */
  el: HTMLElement;
  /** Where the strips row goes under the columns. */
  stripsSlot: HTMLElement;
  /** Draw the cells beside the lanes (tracks as rows) or take them away. */
  rows(on: boolean): void;
}

export function mountLaunchGrid(host: HTMLElement, engine: Engine, player: Player): LaunchGrid {
  const notice = () => host.querySelector<HTMLElement>(".fw-notice");
  const say = (text: string) => {
    const n = notice();
    if (n) setText(n, text);
  };
  let loops = 8;
  const go = () => {
    if (!engine.get("transport").playing) void player.play();
  };

  // ---- launching, shared by both drawings --------------------------------------------------------------------------
  const launchSlot = (trackId: string, scene: number) => {
    const doc = engine.get("document");
    const mediaId = state(doc).slots[trackId]?.[scene];
    if (!mediaId) return void say("Choose a clip for that slot first");
    const { at, label } = launchLanding(engine);
    engine.dispatch({ type: "launch-clip", trackId, mediaId, at, repeats: loops });
    go();
    say(`Launched ${when(label)}`);
  };
  const launchScene = (scene: number) => {
    const doc = engine.get("document");
    const { at, label } = launchLanding(engine);
    const commands = doc.tracks.flatMap((t) => {
      const mediaId = state(doc).slots[t.id]?.[scene];
      return mediaId ? [{ type: "launch-clip" as const, trackId: t.id, mediaId, at, repeats: loops }] : [];
    });
    if (!commands.length) return void say(`Scene ${scene + 1} has no clips`);
    engine.dispatch({ type: "batch", commands });
    go();
    say(`Launched scene ${scene + 1} ${when(label)}: ${commands.length} track${commands.length === 1 ? "" : "s"}`);
  };
  const stopTrack = (trackId: string | null) => {
    const doc = engine.get("document");
    const { at, label } = launchLanding(engine);
    if (trackId) {
      engine.dispatch({ type: "stop-launched", trackId, at });
      return void say(`Stopping ${when(label)}`);
    }
    engine.dispatch({ type: "batch", commands: doc.tracks.map((t) => ({ type: "stop-launched" as const, trackId: t.id, at })) });
    say(`Stopping every track ${when(label)}`);
  };
  const setSlot = (trackId: string, scene: number, mediaId: string | null) => engine.dispatch({ type: "set-launcher-slot", trackId, scene, mediaId });
  // the arrangement into the grid: each track's media in the order its clips first play, one to a scene (the scenes
  // grow to the longest list, up to 16), as one undo step; slots the lanes have nothing for are left as they are
  const fillFromLanes = () => {
    const doc = engine.get("document");
    const lists = doc.tracks.map((t) => ({ id: t.id, media: [...new Set([...t.clips].sort((a, b) => a.start - b.start).map((c) => c.mediaId).filter((m): m is string => !!m && !!doc.media[m]))].slice(0, 16) }));
    const scenes = Math.max(state(doc).scenes, ...lists.map((l) => l.media.length));
    const commands = lists.flatMap((l) => l.media.map((mediaId, scene) => ({ type: "set-launcher-slot" as const, trackId: l.id, scene, mediaId })));
    if (!commands.length) return void say("The lanes have no clips to put in the grid");
    engine.dispatch({ type: "batch", label: "Filled the launch grid from the lanes", commands: [...(scenes !== state(doc).scenes ? [{ type: "set-launcher" as const, scenes }] : []), ...commands] });
    say(`Filled ${commands.length} slot${commands.length === 1 ? "" : "s"} from the lanes`);
  };
  commands.add({
    id: "launcher.fill-from-lanes",
    label: "Fill the launch grid from the lanes",
    group: "Clip",
    description: "Put each track's media into the clip launcher's slots, one to a scene, in the order its clips first play in the lanes (the scenes grow to fit, up to 16); one undo step.",
    run: () => {
      fillFromLanes();
      return { scenes: state(engine.get("document")).scenes };
    },
  });

  // A cell: the launch button with the clip's name, and its chooser (a select over the chevron, or over the whole
  // cell while it is empty), so choosing works by mouse, keyboard and assistive technology alike
  const cellHtml = `<button type="button" class="fw-lg-launch" data-lg="launch"><span class="fw-lg-play">${PLAY}</span><span class="fw-lg-clip" translate="no"></span></button><span class="fw-lg-pick">${CHEVRON}<select class="fw-lg-choose" aria-label="Clip for this slot"></select></span>`;
  const mediaSig = (doc: SessionDoc) => Object.values(doc.media).map((m) => `${m.id}:${m.name}`).join("|");
  const fillCell = (cell: HTMLElement, doc: SessionDoc, trackId: string, scene: number, sig: string) => {
    const chosen = state(doc).slots[trackId]?.[scene] ?? null;
    const select = cell.querySelector<HTMLSelectElement>(".fw-lg-choose");
    if (select && select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      select.replaceChildren(new Option("(empty)", ""), ...Object.values(doc.media).map((m) => {
          const o = new Option(m.name.replace(/\.[a-z0-9]+$/i, ""), m.id);
          o.translate = false;
          return o;
        }));
    }
    const value = chosen && doc.media[chosen] ? chosen : "";
    if (select && select.value !== value) select.value = value;
    const filled = String(!!value);
    if (cell.dataset.filled !== filled) cell.dataset.filled = filled;
    setText(cell.querySelector(".fw-lg-clip"), mediaName(doc, value));
    const launch = cell.querySelector<HTMLElement>(".fw-lg-launch");
    const label = value ? `Launch ${doc.media[value]?.name ?? ""}, scene ${scene + 1}` : `Empty slot, scene ${scene + 1}`;
    if (launch && launch.getAttribute("aria-label") !== label) launch.setAttribute("aria-label", label);
    const color = colorOf(doc, trackId);
    if (cell.style.getPropertyValue("--fw-lg-color") !== color) cell.style.setProperty("--fw-lg-color", color);
  };
  const playingSet = () => {
    const doc = engine.get("document");
    const at = engine.get("transport").positionSamples;
    const playing = engine.get("transport").playing;
    const lit = new Set<string>();
    if (!playing) return lit;
    const l = state(doc);
    for (const t of doc.tracks) {
      const now = t.clips.find((x) => x.launched && x.start <= at && at < x.start + x.length)?.mediaId;
      if (!now) continue;
      (l.slots[t.id] ?? []).forEach((m, s) => m === now && lit.add(`${t.id}:${s}`));
    }
    return lit;
  };
  const light = (root: ParentNode) => {
    const lit = playingSet();
    for (const cell of root.querySelectorAll<HTMLElement>(".fw-lg-cell")) {
      const on = lit.has(`${cell.dataset.track}:${cell.dataset.scene}`);
      if ((cell.dataset.playing === "") !== on) on ? (cell.dataset.playing = "") : delete cell.dataset.playing;
    }
  };
  const bindCells = (root: HTMLElement) => {
    root.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const cell = t.closest<HTMLElement>(".fw-lg-cell");
      if (t.closest('[data-lg="launch"]') && cell) {
        if (cell.dataset.filled === "true") launchSlot(cell.dataset.track ?? "", Number(cell.dataset.scene));
        else cell.querySelector<HTMLSelectElement>(".fw-lg-choose")?.showPicker?.();
        return;
      }
      const scene = t.closest<HTMLElement>("[data-lg-scene]");
      if (scene) return launchScene(Number(scene.dataset.lgScene));
      const stop = t.closest<HTMLElement>("[data-lg-stop]");
      if (stop) return stopTrack(stop.dataset.lgStop || null);
      if (t.closest("[data-lg-fill]")) fillFromLanes();
    });
    root.addEventListener("change", (e) => {
      const select = e.target as HTMLSelectElement;
      const cell = select.closest<HTMLElement>(".fw-lg-cell");
      if (!select.matches(".fw-lg-choose") || !cell) return;
      setSlot(cell.dataset.track ?? "", Number(cell.dataset.scene), select.value || null);
    });
    root.addEventListener("contextmenu", (e) => {
      const cell = (e.target as HTMLElement).closest<HTMLElement>(".fw-lg-cell");
      const select = cell?.querySelector<HTMLSelectElement>(".fw-lg-choose");
      if (!cell || !select) return;
      e.preventDefault();
      openSelect(select);
    });
    root.addEventListener("dragover", (e) => {
      const cell = (e.target as HTMLElement).closest<HTMLElement>(".fw-lg-cell");
      if (!cell || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes(DRAG)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      for (const c of root.querySelectorAll<HTMLElement>(".fw-lg-cell[data-drop]")) if (c !== cell) delete c.dataset.drop;
      cell.dataset.drop = "";
    });
    root.addEventListener("dragleave", (e) => {
      const cell = (e.target as HTMLElement).closest<HTMLElement>(".fw-lg-cell");
      if (cell && !cell.contains(e.relatedTarget as Node)) delete cell.dataset.drop;
    });
    root.addEventListener("drop", (e) => {
      const cell = (e.target as HTMLElement).closest<HTMLElement>(".fw-lg-cell");
      const id = e.dataTransfer?.getData(DRAG);
      if (!cell || !id) return;
      e.preventDefault();
      delete cell.dataset.drop;
      setSlot(cell.dataset.track ?? "", Number(cell.dataset.scene), id);
    });
  };

  // ---- the centre grid: tracks as columns --------------------------------------------------------------------------
  const el = document.createElement("section");
  el.className = "fw-lg";
  el.setAttribute("aria-label", "Launch grid");
  el.hidden = true;
  el.innerHTML = `<div class="fw-lg-bar"><span class="fw-lg-title">Launch grid</span><label class="fw-lg-opt"><span>Launch on</span><select data-lg-quantize aria-label="Where a launch lands">${QUANTIZE.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label><label class="fw-lg-opt"><span>Loops</span><input type="number" min="1" max="64" step="1" value="8" data-lg-loops aria-label="Times a launched clip repeats"></label><label class="fw-lg-opt"><span>Scenes</span><input type="number" min="1" max="16" step="1" value="4" data-lg-scenes aria-label="Scenes in the launcher"></label><button type="button" class="fw-ibtn fw-lg-fill" data-lg-fill title="Put each track's media into its slots in the order its clips play in the lanes">Fill from the lanes</button><span class="fw-lg-hint">Click a clip to launch it, the master column to launch a scene; drag media from the browser onto a slot</span></div><div class="fw-lg-scroll"><div class="fw-lg-cols"><div class="fw-lg-heads"></div><div class="fw-lg-grid"></div><div class="fw-lg-filler" aria-hidden="true"></div><div class="fw-lg-stops"></div><div class="fw-lg-strips"></div></div></div>`;
  const heads = el.querySelector<HTMLElement>(".fw-lg-heads") as HTMLElement;
  const grid = el.querySelector<HTMLElement>(".fw-lg-grid") as HTMLElement;
  const stops = el.querySelector<HTMLElement>(".fw-lg-stops") as HTMLElement;
  const filler = el.querySelector<HTMLElement>(".fw-lg-filler") as HTMLElement;
  const stripsSlot = el.querySelector<HTMLElement>(".fw-lg-strips") as HTMLElement;
  bindCells(el);

  interface Col {
    key: string;
    kind: "track" | "bus" | "master";
    name: string;
  }
  const columns = (doc: SessionDoc): Col[] => [
    ...doc.tracks.filter((t) => !t.hidden).map((t): Col => ({ key: t.id, kind: "track", name: t.name })),
    ...(doc.buses ?? []).map((b): Col => ({ key: b.id, kind: "bus", name: b.name })),
    { key: MASTER, kind: "master", name: "Master" },
  ];
  const renderColumns = () => {
    if (el.hidden) return;
    const doc = engine.get("document");
    const cols = columns(doc);
    const l = state(doc);
    const media = mediaSig(doc);
    const count = String(cols.length);
    if (el.style.getPropertyValue("--fw-lg-count") !== count) el.style.setProperty("--fw-lg-count", count);
    const tracks = String(cols.filter((c) => c.kind === "track").length);
    if (el.style.getPropertyValue("--fw-lg-tracks") !== tracks) el.style.setProperty("--fw-lg-tracks", tracks);
    patchList(heads, cols, {
      key: (c) => c.key,
      create: (c) => {
        const h = document.createElement("div");
        h.className = "fw-lg-head";
        h.dataset.kind = c.kind;
        h.innerHTML = `<span class="fw-lg-head-name" translate="no"></span>`;
        return h;
      },
      update: () => undefined,
    });
    for (const c of cols) {
      const h = heads.querySelector<HTMLElement>(`[data-key="${CSS.escape(c.key)}"]`);
      if (!h) continue;
      setText(h.querySelector(".fw-lg-head-name"), c.name);
      const color = c.kind === "track" ? colorOf(doc, c.key) : c.kind === "bus" ? "var(--text-muted)" : "var(--accent-color)";
      if (h.style.getPropertyValue("--fw-lg-color") !== color) h.style.setProperty("--fw-lg-color", color);
    }
    // rows of scenes: one element per (column, scene); a track's is a cell, a bus's is blank, the master's launches
    const items = Array.from({ length: l.scenes }, (_, s) => cols.map((c) => ({ c, s }))).flat();
    patchList(grid, items, {
      key: ({ c, s }) => `${c.key}:${s}`,
      create: ({ c, s }) => {
        const d = document.createElement("div");
        d.dataset.kind = c.kind;
        if (c.kind === "track") {
          d.className = "fw-lg-cell";
          d.dataset.track = c.key;
          d.dataset.scene = String(s);
          d.innerHTML = cellHtml;
        } else if (c.kind === "master") {
          d.className = "fw-lg-scene";
          d.innerHTML = `<button type="button" class="fw-lg-scene-btn" data-lg-scene="${s}" title="Launch this scene on every track"><span class="fw-lg-play">${PLAY}</span><span>Scene ${s + 1}</span></button>`;
        } else d.className = "fw-lg-blank";
        return d;
      },
      update: () => undefined,
    });
    for (const cell of grid.querySelectorAll<HTMLElement>(".fw-lg-cell")) fillCell(cell, doc, cell.dataset.track ?? "", Number(cell.dataset.scene), media);
    patchList(stops, cols, {
      key: (c) => c.key,
      create: (c) => {
        const d = document.createElement("div");
        d.className = "fw-lg-stop";
        d.dataset.kind = c.kind;
        if (c.kind === "track") d.innerHTML = `<button type="button" class="fw-lg-stop-btn" data-lg-stop="${c.key}" aria-label="Stop this track's launched clip" title="End this track's launched clip where the quantize choice lands">${STOP}</button>`;
        else if (c.kind === "master") d.innerHTML = `<button type="button" class="fw-lg-stop-btn fw-lg-stop-all" data-lg-stop="" title="End every launched clip where the quantize choice lands">${STOP}<span>Stop all</span></button>`;
        return d;
      },
      update: () => undefined,
    });
    // the empty slots below the last scene, drawn per column so the grid reaches the strips
    patchList(filler, cols, {
      key: (c) => c.key,
      create: (c) => {
        const d = document.createElement("div");
        d.className = "fw-lg-fill-col";
        d.dataset.kind = c.kind;
        return d;
      },
      update: () => undefined,
    });
    const q = el.querySelector<HTMLSelectElement>("[data-lg-quantize]");
    if (q && q.value !== l.quantize) q.value = l.quantize;
    const scenes = el.querySelector<HTMLInputElement>("[data-lg-scenes]");
    if (scenes && document.activeElement !== scenes && scenes.value !== String(l.scenes)) scenes.value = String(l.scenes);
    light(el);
  };
  el.addEventListener("change", (e) => {
    const t = e.target as HTMLElement;
    if (t.matches("[data-lg-quantize]")) engine.dispatch({ type: "set-launcher", quantize: (t as HTMLSelectElement).value as LauncherState["quantize"] });
    else if (t.matches("[data-lg-scenes]")) engine.dispatch({ type: "set-launcher", scenes: Math.min(16, Math.max(1, Math.round(Number((t as HTMLInputElement).value) || 4))) });
    else if (t.matches("[data-lg-loops]")) loops = Math.min(64, Math.max(1, Math.round(Number((t as HTMLInputElement).value) || 1)));
  });

  // ---- beside the lanes: tracks as rows ----------------------------------------------------------------------------
  let rowsOn = false;
  const lanes = host.querySelector<HTMLElement>(".fw-lanes");
  const corner = host.querySelector<HTMLElement>(".fw-ruler-corner");
  const sceneHead = document.createElement("div");
  sceneHead.className = "fw-lc-scenes";
  sceneHead.setAttribute("role", "group");
  sceneHead.setAttribute("aria-label", "Scenes");
  bindCells(sceneHead);
  if (lanes) bindCells(lanes);
  const fillButton = document.createElement("button");
  fillButton.type = "button";
  fillButton.className = "fw-lc-fill";
  fillButton.textContent = "Fill";
  fillButton.title = "Put each track's media into its cells in the order its clips play in the lanes";
  fillButton.setAttribute("aria-label", "Fill the cells from the lanes");
  fillButton.addEventListener("click", fillFromLanes);
  const renderRows = () => {
    if (!rowsOn || !lanes) return;
    const doc = engine.get("document");
    const l = state(doc);
    const media = mediaSig(doc);
    const count = String(l.scenes);
    const ws = host.querySelector<HTMLElement>(".fw-workspace");
    if (ws && ws.style.getPropertyValue("--fw-lc-count") !== count) ws.style.setProperty("--fw-lc-count", count);
    for (const lane of lanes.querySelectorAll<HTMLElement>(".fw-lane[data-key]")) {
      const head = lane.querySelector<HTMLElement>(".fw-lane-head");
      if (!head) continue;
      let box = head.querySelector<HTMLElement>(":scope > .fw-lc");
      if (!box) {
        box = document.createElement("div");
        box.className = "fw-lc";
        head.append(box);
      }
      const trackId = lane.dataset.key ?? "";
      patchList(box, Array.from({ length: l.scenes }, (_, s) => s), {
        key: (s) => String(s),
        create: (s) => {
          const d = document.createElement("div");
          d.className = "fw-lg-cell";
          d.dataset.track = trackId;
          d.dataset.scene = String(s);
          d.innerHTML = cellHtml;
          return d;
        },
        update: () => undefined,
      });
      for (const cell of box.querySelectorAll<HTMLElement>(".fw-lg-cell")) {
        if (cell.dataset.track !== trackId) cell.dataset.track = trackId;
        fillCell(cell, doc, trackId, Number(cell.dataset.scene), media);
      }
    }
    patchList(sceneHead, [...Array.from({ length: l.scenes }, (_, s) => s)], {
      key: (s) => String(s),
      create: (s) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "fw-lc-scene";
        b.dataset.lgScene = String(s);
        b.title = "Launch this scene on every track";
        b.innerHTML = `<span class="fw-lg-play">${PLAY}</span><span>${s + 1}</span>`;
        return b;
      },
      update: () => undefined,
    });
    if (corner && sceneHead.parentElement !== corner) corner.append(fillButton, sceneHead);
    light(lanes);
  };
  const clearRows = () => {
    for (const box of lanes?.querySelectorAll(".fw-lane-head > .fw-lc") ?? []) box.remove();
    sceneHead.remove();
    fillButton.remove();
  };
  lanes?.addEventListener("fw-lanes-rendered", () => renderRows());

  engine.subscribe("document", () => {
    renderColumns();
    renderRows();
  });
  engine.subscribe("transport", () => {
    if (!el.hidden) light(el);
    if (rowsOn && lanes) light(lanes);
  });
  new MutationObserver(() => renderColumns()).observe(el, { attributes: true, attributeFilter: ["hidden"] });
  return {
    el,
    stripsSlot,
    rows(on) {
      if (rowsOn === on) return;
      rowsOn = on;
      if (on) renderRows();
      else clearRows();
    },
  };
}
