/**
 * Compact channel strips for the layouts (layouts.ts): one narrow strip per visible track, then each bus and the
 * master, as a row. Each strip has the track's colour and name, its output, a knob per bus send, pan, a vertical
 * fader with its level in dB, a two-channel meter, and mute, solo and record arm. The controls send the same
 * commands as the lanes' heads and the mixer (set-track-gain, set-track-pan, set-track-send, route-track, the bus and
 * master faders), each on release, so one move is one undo step; the number follows a drag as it happens.
 *
 * One module, three uses: a row under the launch grid's columns, a row along the bottom of the window, and the
 * focus strip (the current track beside the master) in the side column's Channel tab. Nodes are made once per
 * track and patched in place on every change of the session; the meters are written as transforms, never as layout.
 */
import type { Engine } from "../engine";
import type { SessionDoc, Track } from "../engine/document";
import type { Player } from "../audio/player";
import { isArmed, onArm, toggleArmed } from "./arm";
import { knobify, syncKnob } from "./knob";
import { patchList, setText } from "../vendor/nodemode/dom-stable";

const FLOOR_DB = -60;
const FALL_DB_PER_SECOND = 20;
const MASTER = "__master";
const toDb = (peak: number) => (peak > 0 ? 20 * Math.log10(peak) : -Infinity);
const letter = (i: number) => String.fromCharCode(65 + (i % 26));
const dbText = (db: number) => (db <= -60 ? "-∞" : db.toFixed(1));
const panText = (pan: number) => (Math.abs(pan) < 0.005 ? "C" : `${Math.round(Math.abs(pan) * 100)}${pan < 0 ? "L" : "R"}`);

type Kind = "track" | "bus" | "master";
interface Row {
  key: string;
  kind: Kind;
  index: number;
  name: string;
  color: string;
  gainDb: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  out: string | null;
  sends: Map<string, number>;
}

export interface Strips {
  /** The row's element, to be placed by the layout. */
  el: HTMLElement;
  /** The track the focus strip shows (null: the first track). */
  focus(trackId: string | null): void;
}

const rowsOf = (doc: SessionDoc, focus: string | null, focusOnly: boolean): Row[] => {
  const buses = doc.buses ?? [];
  const track = (t: Track, i: number): Row => ({
    key: t.id,
    kind: "track",
    index: i + 1,
    name: t.name,
    color: t.color ?? "",
    gainDb: t.gainDb,
    pan: t.pan ?? 0,
    mute: t.mute,
    solo: t.solo,
    out: t.busId ?? null,
    sends: new Map((t.sends ?? []).map((s) => [s.busId, s.gainDb])),
  });
  const master: Row = { key: MASTER, kind: "master", index: 0, name: "Master", color: "", gainDb: doc.masterGainDb ?? 0, pan: 0, mute: false, solo: false, out: null, sends: new Map() };
  if (focusOnly) {
    const i = Math.max(0, doc.tracks.findIndex((t) => t.id === focus));
    const t = doc.tracks[i];
    return t ? [track(t, i), master] : [master];
  }
  return [
    ...doc.tracks.flatMap((t, i) => (t.hidden ? [] : [track(t, i)])),
    ...buses.map((b): Row => ({ key: b.id, kind: "bus", index: 0, name: b.name, color: "", gainDb: b.gainDb, pan: b.pan ?? 0, mute: !!b.mute, solo: false, out: b.out ?? null, sends: new Map() })),
    master,
  ];
};

const TEMPLATE = `<button type="button" class="fw-cs-head" data-cs="pick"><span class="fw-cs-swatch" aria-hidden="true"></span><span class="fw-cs-name" translate="no"></span></button>
<select class="fw-cs-out" aria-label="Output" title="Where this channel plays to"></select>
<div class="fw-cs-sends"></div>
<div class="fw-cs-pan"><input type="range" class="fw-cs-pan-in" min="-1" max="1" step="0.01" value="0" data-default="0" aria-label="Pan"><output class="fw-cs-panval"></output></div>
<div class="fw-cs-mid"><div class="fw-cs-fader"><input type="range" class="fw-cs-vol" min="-60" max="12" step="0.1" value="0" data-default="0" aria-label="Volume in dB"></div><div class="fw-cs-meter-box" aria-hidden="true"><div class="fw-cs-meter"><div class="fw-cs-meter-track"><div class="fw-cs-meter-bar"></div></div><div class="fw-cs-meter-track"><div class="fw-cs-meter-bar"></div></div></div></div></div>
<output class="fw-cs-db"></output>
<div class="fw-cs-btns"><button type="button" class="fw-cs-btn fw-cs-num" data-cs="mute" aria-pressed="false" title="Mute this channel: the number lights when it plays"></button><button type="button" class="fw-cs-btn" data-cs="solo" aria-pressed="false" aria-label="Solo" title="Solo this channel">S</button><button type="button" class="fw-cs-btn fw-cs-arm" data-cs="arm" aria-pressed="false" aria-label="Arm for recording" title="Arm this track for recording">R</button></div>`;

export function createStrips(engine: Engine, player: Player, opts: { focus?: boolean; label: string }): Strips {
  const el = document.createElement("div");
  el.className = opts.focus ? "fw-cs-row fw-cs-focus" : "fw-cs-row";
  el.setAttribute("role", "group");
  el.setAttribute("aria-label", opts.label);
  let focus: string | null = null;
  const meters = new Map<string, HTMLElement[]>();
  const shown = new Map<string, number[]>();

  const create = (r: Row): HTMLElement => {
    const node = document.createElement("div");
    node.className = "fw-cs";
    node.dataset.kind = r.kind;
    node.innerHTML = TEMPLATE;
    for (const input of node.querySelectorAll<HTMLInputElement>(".fw-cs-pan-in")) knobify(input);
    if (r.kind === "master") {
      node.querySelector(".fw-cs-out")?.remove();
      node.querySelector(".fw-cs-pan")?.replaceChildren();
      node.querySelector(".fw-cs-btns")?.replaceChildren();
    }
    if (r.kind === "bus") for (const b of node.querySelectorAll('[data-cs="arm"], [data-cs="solo"]')) b.remove();
    meters.set(r.key, [...node.querySelectorAll<HTMLElement>(".fw-cs-meter-bar")]);
    return node;
  };

  const fillOut = (select: HTMLSelectElement, doc: SessionDoc, r: Row) => {
    const options: [string, string][] = [["", "Master"], ...(doc.buses ?? []).filter((b) => b.id !== r.key).map((b) => [b.id, b.name] as [string, string])];
    const sig = options.map((o) => o.join(":")).join("|");
    if (select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      select.replaceChildren(...options.map(([v, l]) => new Option(l, v)));
    }
    const v = r.out ?? "";
    if (select.value !== v) select.value = v;
  };

  const update = (node: HTMLElement, r: Row, doc: SessionDoc) => {
    if (node.dataset.kind !== r.kind) node.dataset.kind = r.kind;
    const color = r.kind === "track" ? (r.color ? `var(--fw-color-${r.color})` : `var(--fw-color-${["blue", "violet", "amber", "pink", "slate"][(r.index - 1) % 5]})`) : r.kind === "bus" ? "var(--text-muted)" : "var(--accent-color)";
    if (node.style.getPropertyValue("--fw-cs-color") !== color) node.style.setProperty("--fw-cs-color", color);
    setText(node.querySelector(".fw-cs-name"), r.name);
    const head = node.querySelector<HTMLElement>(".fw-cs-head");
    const pick = r.kind === "track" ? `Show ${r.name} in the lanes` : r.name;
    if (head && head.title !== pick) head.title = pick;
    const out = node.querySelector<HTMLSelectElement>(".fw-cs-out");
    if (out && document.activeElement !== out) fillOut(out, doc, r);
    // a knob for each bus this track can send to, lettered A, B, C as the buses are listed
    const sends = node.querySelector<HTMLElement>(".fw-cs-sends");
    if (sends) {
      const buses = r.kind === "track" ? [...(doc.buses ?? [])] : [];
      patchList(sends, buses, {
        key: (b) => b.id,
        create: (b) => {
          const wrap = document.createElement("label");
          wrap.className = "fw-cs-send";
          wrap.innerHTML = `<input type="range" class="fw-cs-send-in" min="-60" max="12" step="0.5" value="-60" data-default="-60"><span class="fw-cs-send-letter"></span>`;
          const input = wrap.querySelector<HTMLInputElement>("input") as HTMLInputElement;
          input.dataset.bus = b.id;
          input.setAttribute("aria-label", b.name);
          knobify(input);
          return wrap;
        },
        update: () => undefined,
      });
      buses.forEach((b, i) => {
        const wrap = sends.querySelector<HTMLElement>(`[data-key="${b.id}"]`);
        const input = wrap?.querySelector<HTMLInputElement>("input");
        if (!wrap || !input) return;
        setText(wrap.querySelector(".fw-cs-send-letter"), letter(i));
        const label = `Send to ${b.name}`;
        if (input.getAttribute("aria-label") !== label) input.setAttribute("aria-label", label);
        const knob = input.previousElementSibling as HTMLElement | null;
        const tip = `${b.name}: drag up or down (Shift for fine), double-click to reset`;
        if (knob && knob.title !== tip) knob.title = tip;
        const v = String(r.sends.get(b.id) ?? -60);
        if (document.activeElement !== input && input.value !== v) {
          input.value = v;
          syncKnob(input);
        }
      });
    }
    const pan = node.querySelector<HTMLInputElement>(".fw-cs-pan-in");
    if (pan && document.activeElement !== pan && pan.value !== String(r.pan)) {
      pan.value = String(r.pan);
      syncKnob(pan);
    }
    if (pan) setText(node.querySelector(".fw-cs-panval"), panText(Number(pan.value)));
    const vol = node.querySelector<HTMLInputElement>(".fw-cs-vol");
    const v = String(Math.round(r.gainDb * 10) / 10);
    if (vol && document.activeElement !== vol && vol.value !== v) vol.value = v;
    if (vol) {
      const fill = `${((Number(vol.value) + 60) / 72) * 100}%`;
      if (vol.style.getPropertyValue("--fw-fill") !== fill) vol.style.setProperty("--fw-fill", fill);
      setText(node.querySelector(".fw-cs-db"), dbText(Number(vol.value)));
    }
    const num = node.querySelector<HTMLElement>(".fw-cs-num");
    if (num) {
      setText(num, r.kind === "track" ? String(r.index) : "M");
      const label = r.mute ? `Unmute ${r.name}` : `Mute ${r.name}`;
      if (num.getAttribute("aria-label") !== label) num.setAttribute("aria-label", label);
    }
    const press = (sel: string, on: boolean) => {
      const b = node.querySelector<HTMLElement>(sel);
      if (b && b.getAttribute("aria-pressed") !== String(on)) b.setAttribute("aria-pressed", String(on));
    };
    press('[data-cs="mute"]', r.kind === "master" ? false : r.mute);
    press('[data-cs="solo"]', r.solo);
    press('[data-cs="arm"]', r.kind === "track" && isArmed(r.key));
    const current = String(!opts.focus && r.key === focus);
    if (node.dataset.current !== current) node.dataset.current = current;
  };

  const render = () => {
    const doc = engine.get("document");
    const rows = rowsOf(doc, focus, !!opts.focus);
    patchList(el, rows, { key: (r) => r.key, create, update: (node, r) => update(node, r, doc) });
    for (const r of rows) {
      const node = el.querySelector<HTMLElement>(`.fw-cs[data-key="${CSS.escape(r.key)}"]`);
      if (node) update(node, r, doc);
    }
    for (const key of meters.keys()) if (!rows.some((r) => r.key === key)) meters.delete(key);
  };

  // the number follows a drag; the command goes on release
  el.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    const node = input.closest<HTMLElement>(".fw-cs");
    if (!node) return;
    if (input.classList.contains("fw-cs-vol")) {
      setText(node.querySelector(".fw-cs-db"), dbText(Number(input.value)));
      input.style.setProperty("--fw-fill", `${((Number(input.value) + 60) / 72) * 100}%`);
    } else if (input.classList.contains("fw-cs-pan-in")) setText(node.querySelector(".fw-cs-panval"), panText(Number(input.value)));
  });
  el.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement | HTMLSelectElement;
    const node = input.closest<HTMLElement>(".fw-cs");
    const key = node?.dataset.key;
    const kind = node?.dataset.kind as Kind | undefined;
    if (!key || !kind) return;
    const value = Number(input.value);
    if (input.classList.contains("fw-cs-vol")) {
      if (kind === "master") engine.dispatch({ type: "set-master-gain", gainDb: value });
      else if (kind === "bus") engine.dispatch({ type: "set-bus-gain", busId: key, gainDb: value });
      else engine.dispatch({ type: "set-track-gain", trackId: key, gainDb: value });
    } else if (input.classList.contains("fw-cs-pan-in")) {
      engine.dispatch(kind === "bus" ? { type: "set-bus-pan", busId: key, pan: value } : { type: "set-track-pan", trackId: key, pan: value });
    } else if (input.classList.contains("fw-cs-send-in")) {
      const busId = (input as HTMLInputElement).dataset.bus ?? "";
      engine.dispatch({ type: "set-track-send", trackId: key, busId, gainDb: value <= -60 ? null : value });
    } else if (input.classList.contains("fw-cs-out")) {
      if (kind === "bus") engine.dispatch({ type: "route-bus", busId: key, to: input.value || null });
      else engine.dispatch({ type: "route-track", trackId: key, busId: input.value || null });
    }
  });
  el.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLElement>("[data-cs]");
    const node = button?.closest<HTMLElement>(".fw-cs");
    const key = node?.dataset.key;
    const kind = node?.dataset.kind as Kind | undefined;
    if (!button || !key || !kind) return;
    const on = button.getAttribute("aria-pressed") !== "true";
    const act = button.dataset.cs;
    if (act === "mute" && kind === "track") engine.dispatch({ type: "set-track-mute", trackId: key, mute: on });
    else if (act === "mute" && kind === "bus") engine.dispatch({ type: "set-bus-mute", busId: key, mute: on });
    else if (act === "solo" && kind === "track") engine.dispatch({ type: "set-track-solo", trackId: key, solo: on });
    else if (act === "arm" && kind === "track") toggleArmed(key);
    else if (act === "pick" && kind === "track") {
      // the lanes' own head click: it makes the track current, so the Track menu, the focus strip and Paste follow
      const name = document.querySelector<HTMLElement>(`.fw-lane[data-key="${CSS.escape(key)}"] .fw-lane-name`);
      name?.click();
      name?.closest(".fw-lane")?.scrollIntoView({ block: "nearest" });
    }
  });

  // levels: the player's peaks, held and let fall at 20 dB a second, drawn as a transform of each bar
  let last = performance.now();
  player.onOutputLevel((left, right, tracks, _loudness, buses) => {
    if (!el.isConnected || el.offsetParent === null) return;
    const now = performance.now();
    const fall = ((now - last) / 1000) * FALL_DB_PER_SECOND;
    last = now;
    const doc = engine.get("document");
    const peaks = (key: string): [number, number] => {
      if (key === MASTER) return [left, right];
      const ti = doc.tracks.findIndex((t) => t.id === key);
      if (ti >= 0) return [tracks[2 * ti] ?? 0, tracks[2 * ti + 1] ?? 0];
      const bi = (doc.buses ?? []).findIndex((b) => b.id === key);
      return bi >= 0 ? [buses[2 * bi] ?? 0, buses[2 * bi + 1] ?? 0] : [0, 0];
    };
    for (const [key, bars] of meters) {
      const p = peaks(key);
      const prev = shown.get(key) ?? [-Infinity, -Infinity];
      const next = [0, 1].map((c) => Math.max(toDb(p[c]), prev[c] - fall));
      shown.set(key, next);
      bars.forEach((bar, j) => {
        const t = `scaleX(${Math.max(0, Math.min(1, (next[j] - FLOOR_DB) / -FLOOR_DB)).toFixed(3)})`;
        if (bar.style.transform !== t) bar.style.transform = t;
      });
    }
  });

  engine.subscribe("document", render);
  onArm(render);
  render();
  return {
    el,
    focus(trackId) {
      if (focus === trackId) return;
      focus = trackId;
      render();
    },
  };
}
