/**
 * Layouts: four arrangements of the same window, for people who come to formwav from other ways of working, and a
 * layout editor to make their own. A layout moves nothing that works: it places finished modules and sets a few
 * data attributes on the workspace that the stylesheet (layouts.css) reads.
 *
 *   arrange   the editor as approved: browser, lanes, side column, the editor dock (the default)
 *   launch    the launch grid in the centre, a column per track with compact channel strips under it, scenes
 *             launched from the master's column; the browser at the left
 *   pattern   compact track heads in their colours, clips as filled blocks, a wide row of channel strips along the
 *             bottom with the master at its end; the browser at the left
 *   cells     the side column at the left on its Channel tab (the current track's strip beside the master), each
 *             track's launch cells beside its head and the lanes to their right
 *
 * Every part is a setting (browser, side column and their sides, the centre, the cells, where the strips go, heads,
 * clips, lane height, strip width, the strips row's height and the editor), so a preset is only a starting point.
 * The current layout is kept by this browser; named layouts are saved with the workspace's own (workspace-layout.ts,
 * the Layout menu of the tool strip), carrying their panes, floating panels and this view, and can be exported and
 * imported as a .json file. Switching is one write per changed attribute, before the next frame: nothing is rebuilt.
 */
import type { Engine } from "../engine";
import type { Player } from "../audio/player";
import { applyDockFloating, dockFloating } from "./dock";
import { commands } from "./commands";
import { createStrips, type Strips } from "./strips";
import { mountLaunchGrid, type LaunchGrid } from "./launch-grid";
import { setText } from "../vendor/nodemode/dom-stable";

export type LayoutBase = "arrange" | "launch" | "pattern" | "cells";
export interface LayoutView {
  base: LayoutBase;
  browser: boolean;
  inspector: boolean;
  sides: "standard" | "swapped";
  center: "timeline" | "grid";
  cells: boolean;
  rack: boolean;
  strips: "off" | "grid" | "bottom";
  channel: boolean;
  heads: "full" | "compact";
  clips: "outlined" | "filled";
  laneHeight: "session" | "small" | "medium" | "large";
  stripWidth: "slim" | "narrow" | "wide";
  bottomHeight: number;
  editor: "keep" | "open" | "closed";
}

const KEY = "formwav.layoutView";
const SAVED = "formwav.layouts";
const PANES = "formwav.panes";
export const LAYOUT_NAMES: Record<LayoutBase, string> = { arrange: "Arrange", launch: "Launch grid", pattern: "Pattern lanes", cells: "Loop cells" };
const LAYOUT_WORDS: Record<LayoutBase, string> = {
  arrange: "Browser, lanes and the side column, with the editor below: the window as it opens",
  launch: "A column of clip slots for each track, with channel strips under them and scenes launched from the master",
  pattern: "Compact track heads, clips as coloured blocks, and every channel strip in a row along the bottom",
  cells: "The current track's channel strip at the left, each track's clip cells beside its head, the lanes after them",
};
export const PRESETS: Record<LayoutBase, LayoutView> = {
  arrange: { base: "arrange", browser: true, inspector: true, sides: "standard", center: "timeline", cells: false, rack: false, strips: "off", channel: false, heads: "full", clips: "outlined", laneHeight: "session", stripWidth: "narrow", bottomHeight: 280, editor: "keep" },
  launch: { base: "launch", browser: true, inspector: false, sides: "standard", center: "grid", cells: false, rack: false, strips: "grid", channel: false, heads: "full", clips: "filled", laneHeight: "session", stripWidth: "narrow", bottomHeight: 280, editor: "closed" },
  pattern: { base: "pattern", browser: true, inspector: false, sides: "standard", center: "timeline", cells: false, rack: false, strips: "bottom", channel: false, heads: "compact", clips: "filled", laneHeight: "small", stripWidth: "slim", bottomHeight: 300, editor: "closed" },
  cells: { base: "cells", browser: false, inspector: true, sides: "swapped", center: "timeline", cells: true, rack: false, strips: "off", channel: true, heads: "full", clips: "filled", laneHeight: "medium", stripWidth: "wide", bottomHeight: 280, editor: "closed" },
};
const BASES = Object.keys(PRESETS) as LayoutBase[];

/** A stored or imported view made whole: unknown keys dropped, every value one the layout knows. */
export function cleanView(raw: unknown): LayoutView {
  const v = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof LayoutView, unknown>>;
  const base: LayoutBase = BASES.includes(v.base as LayoutBase) ? (v.base as LayoutBase) : "arrange";
  const p = PRESETS[base];
  const pick = <K extends keyof LayoutView>(k: K, allowed: readonly LayoutView[K][]): LayoutView[K] => (allowed.includes(v[k] as LayoutView[K]) ? (v[k] as LayoutView[K]) : p[k]);
  return {
    base,
    browser: pick("browser", [true, false]),
    inspector: pick("inspector", [true, false]),
    sides: pick("sides", ["standard", "swapped"]),
    center: pick("center", ["timeline", "grid"]),
    cells: pick("cells", [true, false]),
    rack: pick("rack", [true, false]),
    strips: pick("strips", ["off", "grid", "bottom"]),
    channel: pick("channel", [true, false]),
    heads: pick("heads", ["full", "compact"]),
    clips: pick("clips", ["outlined", "filled"]),
    laneHeight: pick("laneHeight", ["session", "small", "medium", "large"]),
    stripWidth: pick("stripWidth", ["slim", "narrow", "wide"]),
    bottomHeight: typeof v.bottomHeight === "number" && Number.isFinite(v.bottomHeight) ? Math.round(Math.min(520, Math.max(180, v.bottomHeight))) : p.bottomHeight,
    editor: pick("editor", ["keep", "open", "closed"]),
  };
}

const same = (a: LayoutView, b: LayoutView) => (Object.keys(a) as (keyof LayoutView)[]).every((k) => a[k] === b[k]);

let current: LayoutView = PRESETS.arrange;
let applyNow: (v: LayoutView) => void = (v) => {
  current = v;
};
/** The view in use, for a saved layout to carry. */
export function layoutView(): LayoutView {
  return current;
}
/** Apply a view (a saved layout's, an imported one, a preset). */
export function applyLayoutView(v: unknown): void {
  applyNow(cleanView(v));
}

const read = (): LayoutView => {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? cleanView(JSON.parse(raw)) : PRESETS.arrange;
  } catch {
    return PRESETS.arrange;
  }
};
const keep = (v: LayoutView) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* storage refused: the view still applies for this visit */
  }
};
type Saved = Record<string, Record<string, unknown> & { view?: LayoutView }>;
const readSaved = (): Saved => {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? "{}") as Saved;
  } catch {
    return {};
  }
};
const writeSaved = (all: Saved) => {
  try {
    localStorage.setItem(SAVED, JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
};
const panes = (): Record<string, unknown> => {
  try {
    return JSON.parse(localStorage.getItem(PANES) ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
};

const FOCUS_HTML = `<div class="fw-focus-head"><span class="fw-focus-title">Channel</span><span class="fw-focus-who" translate="no"></span></div><div class="fw-focus-strips"></div><div class="fw-focus-inserts"><div class="fw-focus-sub"><span>Inserts</span><button type="button" class="fw-ibtn fw-focus-edit" data-focus="effects">Edit effects</button></div><ol class="fw-focus-list" data-empty="No effects on this track"></ol></div>`;

/** Made before the editor's layout (it adopts the Channel panel) and before the menus are gathered as commands. */
export function mountLayouts(host: HTMLElement, engine: Engine, player: Player): { start(): void } {
  const ws = host.querySelector<HTMLElement>(".fw-workspace");
  const pane = host.querySelector<HTMLElement>(".fw-pane-timeline");
  const stage = host.querySelector<HTMLElement>(".fw-stage");
  if (!ws || !pane || !stage) return { start: () => undefined };

  const grid: LaunchGrid = mountLaunchGrid(host, engine, player);
  const strips: Strips = createStrips(engine, player, { label: "Channel strips" });
  const focus: Strips = createStrips(engine, player, { focus: true, label: "Channel strip of the current track" });
  const bottom = document.createElement("section");
  bottom.className = "fw-cs-bottom";
  bottom.setAttribute("aria-label", "Channel strips");
  bottom.hidden = true;
  bottom.innerHTML = `<div class="fw-cs-grip" role="separator" aria-orientation="horizontal" aria-label="Resize the channel strips" tabindex="0"></div><div class="fw-cs-scroll"></div>`;
  const bottomScroll = bottom.querySelector<HTMLElement>(".fw-cs-scroll") as HTMLElement;
  // the step rack above the lanes: the Media pane's step sequencer moves in (the same node, its pattern kept) and back
  const rack = document.createElement("section");
  rack.className = "fw-rack";
  rack.setAttribute("aria-label", "Step sequencer");
  rack.hidden = true;
  let stepsHome: { parent: Node; next: Node | null } | null = null;
  const placeSteps = (on: boolean) => {
    const steps = host.querySelector<HTMLElement>(".fw-steps");
    if (!steps) return;
    if (on && steps.parentElement !== rack) {
      stepsHome = { parent: steps.parentNode as Node, next: steps.nextSibling };
      rack.append(steps);
    } else if (!on && steps.parentElement === rack && stepsHome) stepsHome.parent.insertBefore(steps, stepsHome.next);
    if (rack.hidden === on) rack.hidden = !on;
  };

  // the Channel panel of the side column (editor-layout.ts adopts it as a tab)
  const channel = document.createElement("section");
  channel.className = "fw-focus-panel";
  channel.setAttribute("aria-label", "Channel");
  channel.innerHTML = FOCUS_HTML;
  channel.querySelector(".fw-focus-strips")?.append(focus.el);
  pane.append(channel);
  let focusTrack: string | null = null;
  const fxName = (fx: { kind: string; id?: string }) => (fx.kind === "processor" && fx.id ? fx.id : fx.kind).replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());
  const renderFocus = () => {
    const doc = engine.get("document");
    const t = doc.tracks.find((x) => x.id === focusTrack) ?? doc.tracks[0];
    setText(channel.querySelector(".fw-focus-who"), t?.name ?? "");
    const list = channel.querySelector<HTMLOListElement>(".fw-focus-list");
    if (!list) return;
    const items = (t?.fx ?? []).map((fx, i) => `${i}:${fxName(fx as { kind: string; id?: string })}:${(fx as { bypass?: boolean }).bypass ? 1 : 0}`);
    if (list.dataset.sig === items.join("|")) return;
    list.dataset.sig = items.join("|");
    list.replaceChildren(
      ...(t?.fx ?? []).map((fx) => {
        const li = document.createElement("li");
        li.className = "fw-focus-fx";
        li.textContent = fxName(fx as { kind: string; id?: string });
        if ((fx as { bypass?: boolean }).bypass) li.dataset.bypass = "";
        return li;
      }),
    );
  };
  host.addEventListener("fw-track", (e) => {
    focusTrack = (e as CustomEvent<string>).detail ?? null;
    focus.focus(focusTrack);
    renderFocus();
  });
  channel.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest('[data-focus="effects"]')) {
      if (focusTrack) host.querySelector<HTMLElement>(`.fw-lane[data-key="${CSS.escape(focusTrack)}"] .fw-lane-name`)?.click();
      host.querySelector<HTMLElement>('.fw-side-tab[data-side="effects"]')?.click();
    }
  });
  engine.subscribe("document", renderFocus);
  renderFocus();

  // the bottom row's height: dragged from its top edge (or arrows on it), kept in the view
  const grip = bottom.querySelector<HTMLElement>(".fw-cs-grip") as HTMLElement;
  const setBottom = (px: number, save: boolean) => {
    const h = Math.round(Math.min(520, Math.max(180, px)));
    const value = `${h}px`;
    if (ws.style.getPropertyValue("--fw-cs-bottom-h") !== value) ws.style.setProperty("--fw-cs-bottom-h", value);
    if (save && h !== current.bottomHeight) {
      current = { ...current, bottomHeight: h };
      keep(current);
      sync();
    }
  };
  let drag: { y0: number; h0: number } | null = null;
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { y0: e.clientY, h0: bottom.offsetHeight };
  });
  grip.addEventListener("pointermove", (e) => drag && setBottom(drag.h0 + drag.y0 - e.clientY, false));
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    setBottom(bottom.offsetHeight, true);
  };
  grip.addEventListener("pointerup", endDrag);
  grip.addEventListener("pointercancel", endDrag);
  grip.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    setBottom(current.bottomHeight + (e.key === "ArrowUp" ? 16 : -16), true);
  });

  // ---- applying a view -----------------------------------------------------------------------------------------------
  const attr = (name: string, value: string) => {
    if (ws.dataset[name] !== value) ws.dataset[name] = value;
  };
  const press = (sel: string, want: boolean) => {
    const b = host.querySelector<HTMLButtonElement>(sel);
    if (b && (b.getAttribute("aria-pressed") === "true") !== want) b.click();
  };
  let started = false;
  const apply = (v: LayoutView) => {
    current = v;
    keep(v);
    if (!started) return;
    attr("layout", v.base);
    attr("sides", v.sides);
    attr("center", v.center);
    attr("heads", v.heads);
    attr("clips", v.clips);
    attr("laneH", v.laneHeight);
    attr("stripW", v.stripWidth);
    attr("strips", v.strips);
    attr("cells", String(v.cells));
    setBottom(v.bottomHeight, false);
    press('.fw-panel-toggle[data-pane="media"]', v.browser);
    const side = host.querySelector<HTMLElement>(".fw-pane-agent");
    if (side && side.hidden === v.inspector) side.hidden = !v.inspector;
    // the centre: the launch grid takes the stage's place; the lanes stay mounted under it, as they were
    if (grid.el.hidden === (v.center === "grid")) grid.el.hidden = v.center !== "grid";
    grid.rows(v.cells);
    attr("rack", String(v.rack));
    placeSteps(v.rack && v.center === "timeline");
    // the strips row goes where the view says; the same node moves, its strips and meters kept
    const home = v.strips === "grid" ? grid.stripsSlot : v.strips === "bottom" ? bottomScroll : null;
    if (home && strips.el.parentElement !== home) home.append(strips.el);
    if (!home && strips.el.isConnected) strips.el.remove();
    if (bottom.hidden !== (v.strips !== "bottom")) bottom.hidden = v.strips !== "bottom";
    // the side column's tab: Channel when the view asks for it, and away from it when the view no longer does
    attr("channel", String(v.channel));
    const chTab = host.querySelector<HTMLElement>('.fw-side-tab[data-side="channel"]');
    if (chTab && chTab.hidden === v.channel) chTab.hidden = !v.channel;
    const tab = host.querySelector<HTMLElement>('.fw-side-tab[aria-selected="true"]')?.dataset.side;
    if (v.channel && tab !== "channel") host.querySelector<HTMLElement>('.fw-side-tab[data-side="channel"]')?.click();
    else if (!v.channel && tab === "channel") host.querySelector<HTMLElement>('.fw-side-tab[data-side="clip"]')?.click();
    const dock = host.querySelector<HTMLElement>(".fw-dock");
    const open = dock?.dataset.open === "true";
    if ((v.editor === "open" && !open) || (v.editor === "closed" && open)) host.querySelector<HTMLButtonElement>('.fw-panel-toggle[data-pane="editor"]')?.click();
    host.dispatchEvent(new CustomEvent("fw-layout", { detail: v }));
    window.dispatchEvent(new Event("resize"));
    sync();
  };
  applyNow = apply;

  // ---- View menu: the four layouts, then the layout editor -----------------------------------------------------------
  const view = host.querySelector<HTMLElement>(".fw-view-pop");
  const items = new Map<LayoutBase, HTMLButtonElement>();
  const sep = () => Object.assign(document.createElement("span"), { className: "fw-menu-sep" });
  const label = Object.assign(document.createElement("span"), { className: "fw-menu-label", textContent: "Layouts" });
  const menuItems: HTMLElement[] = [sep(), label];
  for (const base of BASES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "fw-ibtn";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", "false");
    b.dataset.cmd = `view.layout-${base}`;
    b.title = LAYOUT_WORDS[base];
    b.innerHTML = `<span class="fw-check" aria-hidden="true"></span><span></span>`;
    (b.lastElementChild as HTMLElement).textContent = `${LAYOUT_NAMES[base]} layout`;
    b.addEventListener("click", () => apply(PRESETS[base]));
    items.set(base, b);
    menuItems.push(b);
  }
  const editItem = document.createElement("button");
  editItem.type = "button";
  editItem.className = "fw-ibtn";
  editItem.setAttribute("role", "menuitem");
  editItem.dataset.cmd = "view.layout-editor";
  editItem.title = "Choose where each panel goes, how the lanes and strips look, and save, export or import your own layouts";
  editItem.innerHTML = `<span class="fw-check" aria-hidden="true"></span><span>Customize layout...</span>`;
  menuItems.push(editItem);
  view?.append(...menuItems);

  // ---- the layout editor ---------------------------------------------------------------------------------------------
  const dialog = document.createElement("dialog");
  dialog.className = "fw-export-dialog fw-layout-dialog";
  const seg = (name: keyof LayoutView, label: string, options: [string, string][]) =>
    `<div class="fw-ld-row"><span class="fw-ld-label">${label}</span><span class="fw-ld-seg" role="radiogroup" aria-label="${label}">${options.map(([v, l]) => `<button type="button" role="radio" aria-checked="false" data-ld="${name}" data-v="${v}">${l}</button>`).join("")}</span></div>`;
  const preview = (base: LayoutBase) => {
    const blocks: Record<LayoutBase, string> = {
      arrange: `<i class="b-side"></i><i class="b-lanes"></i><i class="b-col"></i><i class="b-dock"></i>`,
      launch: `<i class="b-side"></i><i class="b-grid"></i><i class="b-strips"></i>`,
      pattern: `<i class="b-side"></i><i class="b-heads"></i><i class="b-blocks"></i><i class="b-mixer"></i>`,
      cells: `<i class="b-col"></i><i class="b-heads"></i><i class="b-cells"></i><i class="b-lanes"></i>`,
    };
    return `<span class="fw-ld-thumb" data-thumb="${base}" aria-hidden="true">${blocks[base]}</span>`;
  };
  dialog.innerHTML = `<form method="dialog">
  <h2 class="fw-dialog-title">Layout</h2>
  <p class="fw-empty-note">Start from a layout, then change any part of it. Every change shows at once and is kept on this computer.</p>
  <div class="fw-ld-presets" role="radiogroup" aria-label="Start from">${BASES.map((b) => `<button type="button" class="fw-ld-preset" role="radio" aria-checked="false" data-ld-preset="${b}" title="${LAYOUT_WORDS[b]}">${preview(b)}<span class="fw-ld-preset-name">${LAYOUT_NAMES[b]}</span></button>`).join("")}</div>
  <p class="fw-ld-state" aria-live="polite"></p>
  <div class="fw-ld-cols">
    <fieldset class="fw-ld-group"><legend>Panels</legend>
      ${seg("browser", "Browser", [["true", "Shown"], ["false", "Hidden"]])}
      ${seg("inspector", "Side column", [["true", "Shown"], ["false", "Hidden"]])}
      ${seg("sides", "Sides", [["standard", "Browser left"], ["swapped", "Browser right"]])}
      ${seg("channel", "Side column opens on", [["false", "Clip"], ["true", "Channel strip"]])}
      ${seg("editor", "Editor", [["keep", "As it is"], ["open", "Open"], ["closed", "Closed"]])}
    </fieldset>
    <fieldset class="fw-ld-group"><legend>Centre</legend>
      ${seg("center", "Centre", [["timeline", "Lanes"], ["grid", "Launch grid"]])}
      ${seg("cells", "Clip cells beside the heads", [["false", "Off"], ["true", "On"]])}
      ${seg("rack", "Step sequencer above the lanes", [["false", "Off"], ["true", "On"]])}
      ${seg("strips", "Channel strips", [["off", "Off"], ["grid", "Under grid"], ["bottom", "At the bottom"]])}
    </fieldset>
    <fieldset class="fw-ld-group"><legend>Look</legend>
      ${seg("heads", "Track heads", [["full", "Full"], ["compact", "Compact"]])}
      ${seg("clips", "Clips", [["outlined", "Outlined"], ["filled", "Filled blocks"]])}
      ${seg("laneHeight", "Lane height", [["session", "Each track's"], ["small", "Small"], ["medium", "Medium"], ["large", "Large"]])}
      ${seg("stripWidth", "Strip width", [["slim", "Slim"], ["narrow", "Narrow"], ["wide", "Wide"]])}
      <div class="fw-ld-row"><span class="fw-ld-label">Strips row height</span><span class="fw-ld-range"><input type="range" min="180" max="520" step="10" data-ld-bottom aria-label="Height of the channel strips along the bottom"><output data-ld-bottom-val></output></span></div>
    </fieldset>
  </div>
  <fieldset class="fw-ld-group fw-ld-saved"><legend>Saved layouts</legend>
    <div class="fw-ld-save"><input type="text" data-ld-name maxlength="60" placeholder="Name this layout" aria-label="Name for the layout"><button type="button" class="fw-ibtn" data-ld-act="save">Save</button><button type="button" class="fw-ibtn" data-ld-act="export" title="Download this layout as a .json file to keep or share">Export...</button><button type="button" class="fw-ibtn" data-ld-act="import" title="Use a layout from a .json file exported by formwav">Import...</button><input type="file" accept=".json,application/json" data-ld-file hidden></div>
    <ol class="fw-ld-list" aria-label="Saved layouts" data-empty="No saved layouts yet"></ol>
  </fieldset>
  <div class="fw-dialog-actions"><button type="button" class="fw-ibtn" data-ld-act="reset" title="Put every part back as the layout you started from has it">Reset to the starting layout</button><button type="submit" class="fw-ibtn" value="close">Done</button></div>
</form>`;
  host.append(dialog);
  const stateLine = dialog.querySelector<HTMLElement>(".fw-ld-state") as HTMLElement;
  const list = dialog.querySelector<HTMLOListElement>(".fw-ld-list") as HTMLOListElement;
  const nameInput = dialog.querySelector<HTMLInputElement>("[data-ld-name]") as HTMLInputElement;
  const bottomInput = dialog.querySelector<HTMLInputElement>("[data-ld-bottom]") as HTMLInputElement;
  const say = (text: string) => setText(stateLine, text);

  const renderList = () => {
    const saved = readSaved();
    const names = Object.keys(saved);
    const sig = names.join("\n");
    if (list.dataset.sig === sig) return;
    list.dataset.sig = sig;
    list.replaceChildren(
      ...names.map((name) => {
        const li = document.createElement("li");
        li.className = "fw-ld-item";
        li.dataset.name = name;
        li.innerHTML = `<span class="fw-ld-item-name" translate="no"></span><span class="fw-ld-item-acts"><button type="button" class="fw-ibtn" data-ld-item="use">Use</button><button type="button" class="fw-ibtn" data-ld-item="update" title="Write the current layout into this one">Update</button><button type="button" class="fw-ibtn" data-ld-item="rename">Rename</button><button type="button" class="fw-ibtn" data-ld-item="delete">Delete</button></span>`;
        (li.querySelector(".fw-ld-item-name") as HTMLElement).textContent = name;
        return li;
      }),
    );
  };
  const sync = () => {
    for (const [base, b] of items) {
      const on = String(current.base === base);
      if (b.getAttribute("aria-checked") !== on) b.setAttribute("aria-checked", on);
    }
    if (!dialog.open) return;
    for (const b of dialog.querySelectorAll<HTMLElement>("[data-ld-preset]")) {
      const on = String(b.dataset.ldPreset === current.base);
      if (b.getAttribute("aria-checked") !== on) b.setAttribute("aria-checked", on);
    }
    for (const b of dialog.querySelectorAll<HTMLElement>("[data-ld]")) {
      const on = String(String(current[b.dataset.ld as keyof LayoutView]) === b.dataset.v);
      if (b.getAttribute("aria-checked") !== on) b.setAttribute("aria-checked", on);
    }
    if (document.activeElement !== bottomInput && bottomInput.value !== String(current.bottomHeight)) bottomInput.value = String(current.bottomHeight);
    setText(dialog.querySelector("[data-ld-bottom-val]"), `${current.bottomHeight} px`);
    say(same(current, PRESETS[current.base]) ? `${LAYOUT_NAMES[current.base]}, as it comes` : `${LAYOUT_NAMES[current.base]}, changed`);
    renderList();
  };
  editItem.addEventListener("click", () => {
    if (!dialog.open) dialog.showModal();
    sync();
  });
  dialog.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const preset = t.closest<HTMLElement>("[data-ld-preset]");
    if (preset) return apply(PRESETS[preset.dataset.ldPreset as LayoutBase]);
    const opt = t.closest<HTMLElement>("[data-ld]");
    if (opt) {
      const k = opt.dataset.ld as keyof LayoutView;
      const raw = opt.dataset.v ?? "";
      return apply(cleanView({ ...current, [k]: raw === "true" ? true : raw === "false" ? false : raw }));
    }
    const act = t.closest<HTMLElement>("[data-ld-act]")?.dataset.ldAct;
    if (act === "reset") return apply(PRESETS[current.base]);
    if (act === "save") {
      const name = nameInput.value.trim();
      if (!name) return void (say("Give the layout a name first"), nameInput.focus());
      const ok = writeSaved({ ...readSaved(), [name]: { ...panes(), floating: dockFloating(), view: current } });
      if (ok) {
        nameInput.value = "";
        try {
          localStorage.setItem("formwav.layouts.active", name);
        } catch {
          /* not kept */
        }
        host.dispatchEvent(new CustomEvent("fw-layouts-changed"));
      }
      say(ok ? "Saved the layout" : "This browser would not keep the layout");
      return renderList();
    }
    if (act === "export") {
      const blob = new Blob([JSON.stringify({ formwavLayout: 1, view: current }, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `formwav-layout-${current.base}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      return say("Exported the layout");
    }
    if (act === "import") return dialog.querySelector<HTMLInputElement>("[data-ld-file]")?.click();
    const itemAct = t.closest<HTMLElement>("[data-ld-item]")?.dataset.ldItem;
    const name = t.closest<HTMLElement>(".fw-ld-item")?.dataset.name;
    if (!itemAct || !name) return;
    const saved = readSaved();
    if (itemAct === "use" && saved[name]) {
      const { floating, view: v } = saved[name];
      if (v) apply(cleanView(v));
      if (Array.isArray(floating)) applyDockFloating(floating);
      say("Using the saved layout");
    } else if (itemAct === "update" && saved[name]) {
      writeSaved({ ...saved, [name]: { ...saved[name], ...panes(), floating: dockFloating(), view: current } });
      say("Updated the saved layout");
    } else if (itemAct === "rename") {
      const next = window.prompt("New name for the layout", name)?.trim();
      if (!next || next === name || saved[next]) return void say(next && saved[next] ? "There is already a layout with that name" : "");
      const { [name]: entry, ...rest } = saved;
      writeSaved({ ...rest, [next]: entry });
      say("Renamed the saved layout");
    } else if (itemAct === "delete") {
      const { [name]: _gone, ...rest } = saved;
      writeSaved(rest);
      say("Deleted the saved layout");
    }
    host.dispatchEvent(new CustomEvent("fw-layouts-changed"));
    renderList();
  });
  bottomInput.addEventListener("input", () => {
    setBottom(Number(bottomInput.value), false);
    setText(dialog.querySelector("[data-ld-bottom-val]"), `${bottomInput.value} px`);
  });
  bottomInput.addEventListener("change", () => apply(cleanView({ ...current, bottomHeight: Number(bottomInput.value) })));
  dialog.querySelector<HTMLInputElement>("[data-ld-file]")?.addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()) as { formwavLayout?: number; view?: unknown };
      if (!data || typeof data !== "object" || data.formwavLayout !== 1) return say("That file is not a formwav layout");
      apply(cleanView(data.view));
      say("Imported the layout");
    } catch {
      say("That file is not a formwav layout");
    }
  });

  // agents: one command to choose a layout by name, a preset's or a saved one's, and one to read what is in use
  commands.add({
    id: "view.use-layout",
    label: "Use a layout",
    group: "View",
    description: "Arrange the window as one of the four layouts (arrange, launch, pattern, cells) or as a layout the person saved, by its name.",
    params: { name: { type: "string", required: true, description: "arrange, launch, pattern or cells, or the name of a saved layout" } },
    mutates: false,
    run: (p) => {
      const name = String(p.name ?? "");
      if (BASES.includes(name as LayoutBase)) {
        apply(PRESETS[name as LayoutBase]);
        return { layout: name };
      }
      const saved = readSaved()[name];
      if (!saved?.view) throw new Error(`No layout called ${name}; the presets are ${BASES.join(", ")}${Object.keys(readSaved()).length ? `, the saved ones ${Object.keys(readSaved()).join(", ")}` : ""}.`);
      apply(cleanView(saved.view));
      return { layout: name };
    },
  });
  commands.add({
    id: "view.layout-state",
    label: "Current layout",
    group: "View",
    description: "The layout in use (every part of it) and the names of the saved layouts.",
    mutates: false,
    run: () => ({ view: current, saved: Object.keys(readSaved()) }),
  });

  return {
    /** After the editor's layout has placed every module: mount the new surfaces and apply the kept view. */
    start() {
      stage.after(grid.el);
      stage.before(rack);
      host.querySelector(".fw-pane-timeline > .fw-dock")?.before(bottom);
      started = true;
      apply(read());
    },
  };
}
