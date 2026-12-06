import type { Player } from "../audio/player";
import { LAYOUT_IDS, layoutTable, type LayoutRow } from "../audio/surround";
import type { Engine, SessionDoc, Track } from "../engine";
import { fxCategory, type Bus, type FxCategory, type TrackFx, type Vca } from "../engine/document";
import { PROCESSOR_BY_ID, PROCESSORS, processorValues } from "../engine/processors";
import { patchList, setText } from "../vendor/nodemode/dom-stable";
import { icon as fcIcon } from "../vendor/formcut/icons";
import { isArmed, onArm, setArmedTrack, toggleArmed, armedTracks } from "./arm";
import { dockFloating } from "./dock";
import { KINDS, PROCESSOR_GROUPS, processorKind } from "./editor-tabs";
import { onMonitorChanged, setTrackMonitor, trackMonitor } from "./inputs";
import { knobify, syncKnob } from "./knob";
import { MIXER_LAYOUTS, mixerLayout, onMixerLayout, setMixerLayout } from "./mixer-prefs";

type Strip = { kind: "track"; item: Track } | { kind: "bus"; item: Bus } | { kind: "vca"; item: Vca } | { kind: "master"; item: { id: string; name: string; gainDb: number; fx?: TrackFx[] } };

const SCALE = [12, 0, -12, -24, -36, -48, -60];
const INSPECTOR_KEY = "formwav.mixerInspector";
const AUTO_MODES: [string, string][] = [["off", "Off"], ["read", "Read"], ["write", "Write"], ["touch", "Touch"], ["latch", "Latch"], ["trim", "Trim"]];
const INSPECTOR_SECTIONS: [string, string][] = [["inserts", "Inserts"], ["sends", "Sends"], ["routing", "Routing"], ["auto", "Automation"]];
const SECTIONS_OF: Record<Strip["kind"], string[]> = { track: ["inserts", "sends", "routing", "auto"], bus: ["inserts", "routing"], vca: ["routing"], master: ["inserts"] };

function stripNode(kind: Strip["kind"]): HTMLElement {
  const node = document.createElement("div");
  node.className = "fw-strip";
  node.dataset.kind = kind;
  const track = kind === "track";
  node.innerHTML =
    `<div class="fw-strip-head"><div class="fw-strip-name"></div><span class="fw-strip-kind">${track ? "Track" : kind === "bus" ? "Bus" : kind === "vca" ? "VCA" : "Output"}</span>` +
    `<button type="button" class="fw-strip-clip" data-clip="false" aria-label="Clip indicator, click to reset" title="Reached 0 dBFS (click to reset)"${kind === "vca" ? " hidden" : ""}></button></div>` +
    `<div class="fw-strip-knob" data-k="pan"${kind === "master" || kind === "vca" ? " data-empty" : ""}><input class="fw-strip-pan" type="range" min="-1" max="1" step="0.01" data-default="0" aria-label="Pan"${kind === "master" || kind === "vca" ? " hidden" : ""}><span class="fw-strip-knob-label">Pan</span><output class="fw-strip-knob-val" data-v="pan"></output></div>` +
    `<div class="fw-strip-knob" data-k="trim"${track ? "" : " data-empty"}><input class="fw-strip-trim" type="range" min="-24" max="24" step="0.5" value="0" data-default="0" aria-label="Input trim" title="Input trim, dB, ahead of the inserts"${track ? "" : " hidden"}><span class="fw-strip-knob-label">Trim</span><output class="fw-strip-knob-val" data-v="trim"></output></div>` +
    `<div class="fw-strip-fader-box"><div class="fw-strip-scale" aria-hidden="true">${SCALE.map((db) => `<span style="--at:${((db + 60) / 72).toFixed(4)}">${db > 0 ? "+" : ""}${db}</span>`).join("")}</div>` +
    `<input class="fw-strip-fader" type="range" min="-60" max="12" step="0.1" data-default="0" aria-label="Volume">` +
    `<div class="fw-strip-meter-box"><div class="fw-strip-meter" aria-hidden="true"><div class="fw-out-track"><div class="fw-out-bar"></div><span class="fw-out-hold"></span></div><div class="fw-out-track"><div class="fw-out-bar"></div><span class="fw-out-hold"></span></div>${kind === "master" ? ["L", "R", "C", "LFE", "Ls", "Rs"].map((ch) => `<div class="fw-out-track fw-out-51" data-ch="${ch}" title="5.1 ${ch}" hidden><div class="fw-out-bar"></div></div>`).join("") : ""}</div></div></div>` +
    `<output class="fw-strip-db"></output>` +
    `<div class="fw-strip-buttons">` +
    `<button type="button" class="fw-strip-mute" aria-pressed="false" aria-label="Mute" title="Mute"${kind === "master" ? " hidden" : ""}>M</button>` +
    `<button type="button" class="fw-strip-solo" aria-pressed="false" aria-label="Solo" title="Solo (Alt-click solos it alone; Cmd or Ctrl-click makes it solo safe)"${track ? "" : " hidden"}>S</button>` +
    `<button type="button" class="fw-strip-rec" aria-pressed="false" aria-label="Record arm" title="Arm for recording (Shift-click arms it with the others)"${track ? "" : " hidden"}>Rec</button>` +
    `<button type="button" class="fw-strip-in" aria-pressed="false" aria-label="Input monitor" title="Hear this track's input while it records"${track ? "" : " hidden"}>In</button>` +
    `<button type="button" class="fw-strip-phase" aria-pressed="false" aria-label="Invert polarity" title="Invert the polarity, ahead of the inserts"${track ? "" : " hidden"}>&#216;</button>` +
    `<select class="fw-strip-auto" aria-label="Automation mode" title="Read plays the automation; Write, Touch, Latch and Trim record the fader into it while playing; Off plays the fader, pan and filters as set and keeps the lanes"${track ? "" : " hidden"}>${AUTO_MODES.map(([v, l]) => `<option value="${v}"${v === "read" ? " selected" : ""}>${l}</option>`).join("")}</select>` +
    `<button type="button" class="fw-strip-byp" aria-pressed="false" aria-label="Bypass inserts" title="Bypass every insert, or switch them all back on"${kind === "bus" || kind === "master" ? "" : " hidden"}>Byp</button>` +
    `<output class="fw-strip-lufs" title="Integrated loudness of what plays, LUFS"${kind !== "master" ? " hidden" : ""}>-- LUFS I</output>` +
    `</div>`;
  return node;
}

/** The channel inspector beside the strips: the selected strip's pan, trim, routing, inserts, sends and automation. */
function inspectorNode(): HTMLElement {
  const node = document.createElement("aside");
  node.className = "fw-mixer-inspector";
  node.setAttribute("aria-label", "Channel inspector");
  const knob = (k: string, input: string, label: string) => `<div class="fw-strip-knob" data-k="${k}">${input}<span class="fw-strip-knob-label">${label}</span><output class="fw-strip-knob-val" data-v="${k}"></output></div>`;
  node.innerHTML =
    `<div class="fw-insp-head"><h3 class="fw-strip-name"></h3><span class="fw-insp-kind"></span></div>` +
    `<div class="fw-insp-knobs">${knob("pan", `<input class="fw-strip-pan" type="range" min="-1" max="1" step="0.01" data-default="0" aria-label="Pan">`, "Pan")}${knob("trim", `<input class="fw-strip-trim" type="range" min="-24" max="24" step="0.5" value="0" data-default="0" aria-label="Input trim" title="Input trim, dB, ahead of the inserts">`, "Input trim")}</div>` +
    `<div class="fw-insp-tabs" role="tablist" aria-label="Inspector">${INSPECTOR_SECTIONS.map(([id, label]) => `<button type="button" role="tab" class="fw-insp-tab" data-insp-tab="${id}" aria-selected="false">${label}</button>`).join("")}</div>` +
    `<div class="fw-insp-body">` +
    `<section class="fw-insp-sec" data-sec="routing"><span class="fw-insp-label">Routing</span><div class="fw-insp-grid">` +
    `<label class="fw-insp-field" data-for="track">Output<select class="fw-strip-out" aria-label="Output"></select></label>` +
    `<label class="fw-insp-field" data-for="track">VCA<select class="fw-strip-vca" aria-label="VCA"></select></label>` +
    `<label class="fw-insp-field" data-for="bus">Output<select class="fw-strip-bus-out" aria-label="Output" title="Where this bus plays: the master, or another bus"></select></label>` +
    `<button type="button" class="fw-ibtn fw-strip-coalesce" data-for="vca" title="Write this VCA's level, its lane or its fader, into each of its tracks' volume and set the VCA back to 0 dB; the mix does not change">Coalesce</button>` +
    `<button type="button" class="fw-ibtn fw-strip-remove" data-for="bus vca" title="Remove; its tracks go back to the master or leave the VCA">Remove</button>` +
    `</div></section>` +
    `<section class="fw-insp-sec" data-sec="inserts"><span class="fw-insp-label">Inserts</span><div class="fw-insp-fx"></div><p class="fw-insp-empty" data-empty-fx>No inserts yet</p>` +
    `<select class="fw-insp-add" aria-label="Add an effect"><option value="">Add an effect</option>${addOptions()}</select></section>` +
    `<section class="fw-insp-sec" data-sec="sends"><span class="fw-insp-label">Sends</span><div class="fw-strip-sends"></div>` +
    `<select class="fw-strip-send" aria-label="Add a send" title="Send this track to a bus as well, after its inserts and fader (Pre takes it before the fader)"></select></section>` +
    `<section class="fw-insp-sec" data-sec="auto"><span class="fw-insp-label">Automation</span><div class="fw-insp-modes" role="group" aria-label="Automation mode">${AUTO_MODES.map(([v, l]) => `<button type="button" class="fw-insp-mode" data-auto-mode="${v}" aria-pressed="false">${l}</button>`).join("")}</div></section>` +
    `</div>`;
  return node;
}

function addOptions(): string {
  const groups = new Map<string, string[]>();
  for (const p of PROCESSORS) {
    const group = PROCESSOR_GROUPS[p.category] ?? "Utility";
    groups.set(group, [...(groups.get(group) ?? []), `<option value="${p.id}">${p.name}</option>`]);
  }
  return [...groups].map(([group, options]) => `<optgroup label="${group}">${options.join("")}</optgroup>`).join("");
}

const fxName = (f: TrackFx) => (f.kind === "processor" ? (processorKind(f.id)?.label ?? f.id) : f.kind === "plugin" ? (f.label ?? f.name) : (KINDS[f.kind]?.label ?? f.kind));

function fxRow(): HTMLElement {
  const row = document.createElement("div");
  row.className = "fw-insp-fx-row";
  row.innerHTML = `<span class="fw-insp-fx-name" translate="no"></span><button type="button" class="fw-ibtn fw-insp-fx-on" aria-pressed="true" title="On or bypassed">On</button><button type="button" class="fw-icon-btn fw-insp-fx-remove" aria-label="Remove this insert" title="Remove this insert">&#215;</button>`;
  return row;
}

const dbText = (db: number) => `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
const panText = (pan: number) => (Math.abs(pan) < 0.005 ? "C" : `${pan < 0 ? "L" : "R"} ${Math.round(Math.abs(pan) * 100)}`);

function sendRow(): HTMLElement {
  const row = document.createElement("div");
  row.className = "fw-send-row";
  row.innerHTML =
    `<span class="fw-send-name" translate="no"></span>` +
    `<button type="button" class="fw-send-remove fw-icon-btn" aria-label="Remove this send" title="Remove this send">&#215;</button>` +
    `<input class="fw-send-level" type="range" min="-60" max="12" step="0.5" data-default="-12" aria-label="Send level">` +
    `<button type="button" class="fw-send-pre fw-ibtn" aria-pressed="false" title="Pre-fader: send before the track's fader and volume lane, so the fader does not move it">Pre</button>` +
    `<button type="button" class="fw-send-mute fw-ibtn" aria-pressed="false" title="Mute this send">M</button>` +
    `<input class="fw-send-pan" type="range" min="-1" max="1" step="0.01" aria-label="Send pan">`;
  return row;
}

function setAttr(el: Element | null, name: string, value: string): void {
  if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function updateStrip(node: HTMLElement, strip: Strip, doc: SessionDoc): void {
  setText(node.querySelector(".fw-strip-name"), strip.item.name);
  const palette = ["blue", "violet", "amber", "pink", "slate"]; // a new track's colours: not cyan or green, which read as the app's hue
  const color = strip.kind === "track" ? `var(--fw-color-${strip.item.color ?? palette[Math.max(0, doc.tracks.indexOf(strip.item)) % palette.length]})` : strip.kind === "master" ? "var(--accent-color)" : "var(--text-muted)";
  if (node.style.getPropertyValue("--fw-strip-color") !== color) node.style.setProperty("--fw-strip-color", color);
  if (strip.kind === "master" || strip.kind === "bus") {
    const fx = strip.item.fx ?? [];
    const byp = node.querySelector<HTMLButtonElement>(".fw-strip-byp");
    if (byp && byp.disabled !== !fx.length) byp.disabled = !fx.length;
    setAttr(byp, "aria-pressed", String(fx.length > 0 && fx.every((f) => f.bypass)));
  }
  if (strip.kind === "master") {
    const masterFader = node.querySelector<HTMLInputElement>(".fw-strip-fader");
    if (masterFader && node.dataset.dragging !== "fader") {
      const value = String(strip.item.gainDb);
      if (masterFader.value !== value) masterFader.value = value;
      setText(node.querySelector(".fw-strip-db"), dbText(strip.item.gainDb));
    }
    return;
  }
  const fader = node.querySelector<HTMLInputElement>(".fw-strip-fader");
  const pan = node.querySelector<HTMLInputElement>(".fw-strip-pan");
  const off = strip.kind === "track" && strip.item.autoOff === true;
  const automation = strip.kind === "track" && !off ? strip.item.automation : undefined;
  const mode = node.querySelector<HTMLSelectElement>(".fw-strip-auto");
  if (strip.kind === "track" && mode) {
    if (off && mode.value !== "off") mode.value = "off";
    else if (!off && mode.value === "off") mode.value = "read";
  }
  const volumeAuto = !!automation?.volume?.length;
  const panAuto = !!automation?.pan?.length;
  // the fader follows the automation in Read; in Write, Touch, Latch and Trim it records over it
  const followed = volumeAuto && (mode?.value ?? "read") === "read";
  if (fader && node.dataset.dragging !== "fader") {
    const value = String(strip.item.gainDb);
    if (fader.value !== value) fader.value = value;
    if (fader.disabled !== followed) fader.disabled = followed;
    setAttr(fader, "title", followed ? "Volume follows this track's automation (choose Touch, Latch, Write or Trim to record over it)" : "Volume");
    setText(node.querySelector(".fw-strip-db"), followed ? "auto" : dbText(strip.item.gainDb));
  }
  if (pan && strip.kind !== "vca") {
    knobify(pan);
    const value = String(strip.item.pan ?? 0);
    if (pan.value !== value) pan.value = value;
    if (pan.disabled !== panAuto) pan.disabled = panAuto;
    setAttr(pan, "title", panAuto ? "Pan follows this track's automation" : `Pan ${(strip.item.pan ?? 0).toFixed(2)}`);
    syncKnob(pan);
    setText(node.querySelector('[data-v="pan"]'), panAuto ? "auto" : panText(strip.item.pan ?? 0));
  }
  setAttr(node.querySelector(".fw-strip-mute"), "aria-pressed", String(!!strip.item.mute));
  const busOut = strip.kind === "bus" ? node.querySelector<HTMLSelectElement>(".fw-strip-bus-out") : null;
  if (busOut && strip.kind === "bus") {
    const buses = doc.buses ?? [];
    const feeds = (b: Bus) => {
      for (let at: string | undefined = b.id; at; at = buses.find((x) => x.id === at)?.out) if (at === strip.item.id) return true;
      return false;
    };
    const options = [["", "Master"], ...buses.filter((b) => !feeds(b)).map((b) => [b.id, b.name])];
    const signature = JSON.stringify(options);
    if (busOut.dataset.options !== signature) {
      busOut.dataset.options = signature;
      busOut.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    }
    if (busOut.value !== (strip.item.out ?? "")) busOut.value = strip.item.out ?? "";
  }
  if (strip.kind === "track") {
    if ((node.dataset.inactive !== undefined) !== !!strip.item.inactive) {
      if (strip.item.inactive) node.dataset.inactive = "";
      else delete node.dataset.inactive;
    }
    setAttr(node.querySelector(".fw-strip-solo"), "aria-pressed", String(strip.item.solo));
    const solo = node.querySelector<HTMLElement>(".fw-strip-solo");
    if (solo && (solo.dataset.safe === "true") !== !!strip.item.soloSafe) solo.dataset.safe = String(!!strip.item.soloSafe);
    setAttr(solo, "title", strip.item.soloSafe ? "Solo safe: plays through other tracks' solos (Cmd or Ctrl-click to clear)" : "Solo (Alt-click solos it alone; Cmd or Ctrl-click makes it solo safe)");
    setAttr(node.querySelector(".fw-strip-phase"), "aria-pressed", String(!!strip.item.invert));
    setAttr(node.querySelector(".fw-strip-rec"), "aria-pressed", String(isArmed(strip.item.id)));
    setAttr(node.querySelector(".fw-strip-in"), "aria-pressed", String(trackMonitor(strip.item.id)));
    const trim = node.querySelector<HTMLInputElement>(".fw-strip-trim");
    if (trim && node.dataset.dragging !== "trim") {
      knobify(trim);
      const value = String(strip.item.trimDb ?? 0);
      if (trim.value !== value) trim.value = value;
      setAttr(trim, "title", `Input trim ${dbText(strip.item.trimDb ?? 0)}, ahead of the inserts`);
      syncKnob(trim);
      setText(node.querySelector('[data-v="trim"]'), dbText(strip.item.trimDb ?? 0));
    }
    const out = node.querySelector<HTMLSelectElement>(".fw-strip-out");
    if (out) {
      const options = [["", "Master"], ...(doc.buses ?? []).map((b) => [b.id, b.name])];
      const signature = JSON.stringify(options);
      if (out.dataset.options !== signature) {
        out.dataset.options = signature;
        out.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
      }
      const value = strip.item.busId ?? "";
      if (out.value !== value) out.value = value;
    }
    const sends = strip.item.sends ?? [];
    const send = node.querySelector<HTMLSelectElement>(".fw-strip-send");
    if (send) {
      const options = [["", "Add a send"], ...(doc.buses ?? []).filter((b) => !sends.some((x) => x.busId === b.id)).map((b) => [b.id, b.name])];
      const signature = JSON.stringify(options);
      if (send.dataset.options !== signature) {
        send.dataset.options = signature;
        send.replaceChildren(...options.map(([v, label]) => new Option(label, v)));
      }
      if (send.value !== "") send.value = "";
    }
    const rows = node.querySelector<HTMLElement>(".fw-strip-sends");
    if (rows) {
      patchList(rows, [...sends], { key: (x) => x.busId, create: sendRow, update: () => undefined });
      for (const row of rows.children as HTMLCollectionOf<HTMLElement>) {
        const x = sends.find((y) => y.busId === row.dataset.key);
        if (!x) continue;
        setText(row.querySelector(".fw-send-name"), doc.buses?.find((b) => b.id === x.busId)?.name ?? "");
        const level = row.querySelector<HTMLInputElement>(".fw-send-level");
        if (level && node.dataset.dragging !== `send-${x.busId}` && Number(level.value) !== x.gainDb) level.value = String(x.gainDb);
        setAttr(level, "title", `Send level ${dbText(x.gainDb)}${x.automation?.length ? ", follows its lane" : ""}`);
        const sendPan = row.querySelector<HTMLInputElement>(".fw-send-pan");
        if (sendPan && Number(sendPan.value) !== (x.pan ?? strip.item.pan ?? 0)) sendPan.value = String(x.pan ?? strip.item.pan ?? 0);
        setAttr(sendPan, "title", x.pan === undefined ? "Send pan follows the track (double-click to set it back)" : `Send pan ${x.pan.toFixed(2)} (double-click to follow the track)`);
        setAttr(row.querySelector(".fw-send-pre"), "aria-pressed", String(!!x.pre));
        setAttr(row.querySelector(".fw-send-mute"), "aria-pressed", String(!!x.mute));
      }
    }
    const vcaSel = node.querySelector<HTMLSelectElement>(".fw-strip-vca");
    if (vcaSel) {
      const options = [["", "No VCA"], ...(doc.vcas ?? []).map((v) => [v.id, v.name])];
      const signature = JSON.stringify(options);
      if (vcaSel.dataset.options !== signature) {
        vcaSel.dataset.options = signature;
        vcaSel.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
      }
      const value = strip.item.vcaId ?? "";
      if (vcaSel.value !== value) vcaSel.value = value;
    }
  }
}

function showFor(el: Element | null, on: boolean): void {
  if (el instanceof HTMLElement && el.hidden === on) el.hidden = !on;
}

function updateInspector(node: HTMLElement, strip: Strip, doc: SessionDoc, mode: string, tab: string): void {
  if (node.dataset.key !== strip.item.id) node.dataset.key = strip.item.id;
  if (node.dataset.kind !== strip.kind) {
    node.dataset.kind = strip.kind;
    delete node.dataset.dragging;
  }
  updateStrip(node, strip, doc);
  setText(node.querySelector(".fw-insp-kind"), strip.kind === "track" ? "Track" : strip.kind === "bus" ? "Bus" : strip.kind === "vca" ? "VCA" : "Output");
  const sections = SECTIONS_OF[strip.kind];
  showFor(node.querySelector('[data-k="pan"]'), strip.kind === "track" || strip.kind === "bus");
  showFor(node.querySelector('[data-k="trim"]'), strip.kind === "track");
  showFor(node.querySelector(".fw-insp-knobs"), strip.kind === "track" || strip.kind === "bus");
  for (const el of node.querySelectorAll<HTMLElement>("[data-for]")) showFor(el, el.dataset.for!.split(" ").includes(strip.kind));
  for (const sec of node.querySelectorAll<HTMLElement>(".fw-insp-sec")) showFor(sec, sections.includes(sec.dataset.sec!));
  for (const t of node.querySelectorAll<HTMLElement>("[data-insp-tab]")) {
    showFor(t, sections.includes(t.dataset.inspTab!));
    setAttr(t, "aria-selected", String(t.dataset.inspTab === tab));
  }
  for (const b of node.querySelectorAll<HTMLElement>("[data-auto-mode]")) setAttr(b, "aria-pressed", String(b.dataset.autoMode === mode));
  const fx = strip.kind === "vca" ? [] : (strip.item.fx ?? []);
  const list = node.querySelector<HTMLElement>(".fw-insp-fx");
  if (list) {
    patchList(list, fx.map((f, i) => ({ f, key: `${i}:${f.kind === "processor" ? f.id : f.kind}` })), { key: (x) => x.key, create: fxRow, update: () => undefined });
    [...list.children].forEach((row, i) => {
      const f = fx[i];
      if (!f) return;
      setText(row.querySelector(".fw-insp-fx-name"), fxName(f));
      const on = row.querySelector(".fw-insp-fx-on");
      setAttr(on, "aria-pressed", String(!f.bypass));
      setText(on, f.bypass ? "Off" : "On");
    });
  }
  showFor(node.querySelector("[data-empty-fx]"), !fx.length);
}

/** A console-style mixer docked over the bottom of the timeline, toggled from the transport bar or with X. */
export function mountMixer(host: HTMLElement, engine: Engine, player: Player): void {
  const transport = host.querySelector<HTMLElement>(".fw-transport");
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "fw-mode";
  toggle.innerHTML = `${fcIcon("mixer")}<span>Mixer</span>`;
  toggle.title = "Show the mixer (X)";
  toggle.setAttribute("aria-pressed", "false");
  (host.querySelector<HTMLElement>('.fw-tool-tray [data-group="view"]') ?? host.querySelector<HTMLElement>(".fw-tool-tray") ?? transport)?.append(toggle);

  const panel = document.createElement("section");
  panel.className = "fw-mixer";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Mixer");
  const strips = document.createElement("div");
  strips.className = "fw-mixer-strips";
  // Buses and VCAs are made here: buses had routing but no way to be created from the interface.
  const bar = document.createElement("div");
  bar.className = "fw-mixer-bar";
  bar.innerHTML =
    `<button type="button" class="fw-ibtn" data-mix="add-bus">Add bus</button><button type="button" class="fw-ibtn" data-mix="add-vca" title="A fader for a group of tracks, with no audio through it">Add VCA</button>` +
    `<button type="button" class="fw-ibtn" data-mix="clear-solos" title="Unsolo every track">Clear solos</button><button type="button" class="fw-ibtn" data-mix="clear-mutes" title="Unmute every track">Clear mutes</button>` +
    `<select class="fw-mix-bypass" aria-label="Bypass inserts" title="Bypass or switch on a kind of insert on every track (the selected clip's tracks when clips are selected)"><option value="">Bypass inserts</option><option value="all">All inserts</option><option value="eq">EQ</option><option value="dynamics">Dynamics</option><option value="reverb">Reverb</option><option value="delay">Delay</option><option value="modulation">Modulation</option></select>` +
    `<select class="fw-mix-panlaw" aria-label="Pan law" title="How loud a mono track panned to the centre plays: 0 dB balance, or -3, -4.5 or -6 dB in each side"><option value="0">Pan law 0 dB</option><option value="-3">Pan law -3 dB</option><option value="-4.5">Pan law -4.5 dB</option><option value="-6">Pan law -6 dB</option></select>` +
    `<select class="fw-mix-layout" aria-label="Mixer layout" title="How the mixer lays out its channels; also in Preferences, Interface">${MIXER_LAYOUTS.map(([id, label]) => `<option value="${id}">${label}</option>`).join("")}</select>` +
    `<button type="button" class="fw-ibtn" data-mix="inspector" aria-pressed="true" title="Show or hide the channel inspector; hidden, the strips take its room">Inspector</button>` +
    `<button type="button" class="fw-ibtn" data-mix="detach" aria-pressed="false" title="Float the mixer in its own window you can move and resize">Detach</button>`;
  let selectedClips: string[] = [];
  host.addEventListener("fw-selection", (e) => {
    selectedClips = (e as CustomEvent<string[]>).detail ?? [];
  });
  bar.addEventListener("click", (e) => {
    const action = (e.target as HTMLElement).closest<HTMLElement>("[data-mix]")?.dataset.mix;
    const doc = engine.get("document");
    if (action === "add-bus") engine.dispatch({ type: "add-bus", name: `Bus ${(doc.buses ?? []).length + 1}` });
    else if (action === "add-vca") engine.dispatch({ type: "add-vca", name: `VCA ${(doc.vcas ?? []).length + 1}` });
    else if (action === "clear-solos") engine.dispatch({ type: "clear-solos" });
    else if (action === "clear-mutes") engine.dispatch({ type: "clear-mutes" });
    else if (action === "inspector") {
      const shown = panel.dataset.inspector === "off";
      panel.dataset.inspector = shown ? "on" : "off";
      setAttr(bar.querySelector('[data-mix="inspector"]'), "aria-pressed", String(shown));
      try {
        localStorage.setItem(INSPECTOR_KEY, shown ? "on" : "off");
      } catch {
        /* storage blocked: this visit only */
      }
      queueView();
    } else if (action === "detach") {
      const floating = dockFloating().some((s) => s.id === "mixer");
      const w = Math.min(1240, window.innerWidth - 48);
      // clear of the dock bar, the transport and the status bar at the foot of the window
      const h = Math.min(780, window.innerHeight - 64 - 140);
      host.dispatchEvent(new CustomEvent("fw-dock-float", { detail: { id: "mixer", floating: !floating, at: { id: "mixer", x: (window.innerWidth - w) / 2, y: 64, w, h } } }));
    }
  });
  const detach = bar.querySelector<HTMLButtonElement>('[data-mix="detach"]')!;
  const paintDetach = (floating: boolean) => {
    setAttr(detach, "aria-pressed", String(floating));
    setText(detach, floating ? "Dock" : "Detach");
    setAttr(detach, "title", floating ? "Put the mixer back in the editor dock" : "Float the mixer in its own window you can move and resize");
  };
  host.addEventListener("fw-dock-floated", (e) => {
    const { id, floating } = (e as CustomEvent<{ id: string; floating: boolean }>).detail;
    if (id === "mixer") paintDetach(floating);
  });
  bar.addEventListener("change", (e) => {
    const el = e.target as HTMLSelectElement;
    const doc = engine.get("document");
    if (el.classList.contains("fw-mix-layout")) setMixerLayout(el.value);
    else if (el.classList.contains("fw-mix-panlaw")) {
      const law = el.value === "-3" || el.value === "-4.5" || el.value === "-6" ? el.value : "0";
      engine.dispatch({ type: "set-pan-law", law });
    } else if (el.classList.contains("fw-mix-bypass") && el.value) {
      const category = el.value as FxCategory;
      const chosen = doc.tracks.filter((t) => t.clips.some((c) => selectedClips.includes(c.id)));
      const tracks = chosen.length ? chosen : doc.tracks;
      // bypass when any matching insert is on; when all are already off, switch them back on
      const anyOn = tracks.some((t) => (t.fx ?? []).some((f) => !f.bypass && (category === "all" || fxCategory(f) === category)));
      engine.dispatch({ type: "bypass-fx-category", trackIds: tracks.map((t) => t.id), category, bypass: anyOn });
      el.value = "";
      el.blur();
    }
  });
  const body = document.createElement("div");
  body.className = "fw-mixer-body";
  const inspector = inspectorNode();
  body.append(strips, inspector);
  // every channel as a chip: the ones in view lit, a click brings one into view, the arrows page through the rest
  // (formwav draws no scrollbars, so this is how what is past the edge stays visible and reachable)
  const nav = document.createElement("div");
  nav.className = "fw-mixer-nav";
  nav.innerHTML = `<button type="button" class="fw-ibtn fw-mixer-page" data-page="-1" aria-label="Previous channels" title="Previous channels">&#8249;</button><div class="fw-mixer-chips" role="list" aria-label="Channels"></div><button type="button" class="fw-ibtn fw-mixer-page" data-page="1" aria-label="More channels" title="More channels">&#8250;</button><span class="fw-mixer-count" aria-live="polite"></span>`;
  const chips = nav.querySelector<HTMLElement>(".fw-mixer-chips")!;
  const moreBelow = document.createElement("button");
  moreBelow.type = "button";
  moreBelow.className = "fw-ibtn fw-mixer-below";
  moreBelow.hidden = true;
  moreBelow.textContent = "More below";
  moreBelow.title = "The mixer is taller than the space it has: scroll down, drag the editor taller, or Detach it";
  moreBelow.addEventListener("click", () => panel.scrollBy({ top: panel.clientHeight * 0.8, behavior: "smooth" }));
  nav.append(moreBelow);
  panel.append(bar, nav, body);
  const applyLayout = (layout: string) => {
    if (panel.dataset.layout !== layout) panel.dataset.layout = layout;
    const select = bar.querySelector<HTMLSelectElement>(".fw-mix-layout");
    if (select && select.value !== layout) select.value = layout;
  };
  applyLayout(mixerLayout());
  try {
    if (localStorage.getItem(INSPECTOR_KEY) === "off") {
      panel.dataset.inspector = "off";
      setAttr(bar.querySelector('[data-mix="inspector"]'), "aria-pressed", "false");
    }
  } catch {
    /* storage blocked: the inspector shows */
  }
  let viewRaf = 0;
  const across = () => !(panel.dataset.layout ?? "").startsWith("rows");
  const edges = (pos: number, max: number) => `${pos > 2 ? "start" : ""}${pos > 2 && pos < max - 2 ? " " : ""}${pos < max - 2 ? "end" : ""}`;
  const paintView = () => {
    viewRaf = 0;
    if (panel.hidden) return;
    const box = strips.getBoundingClientRect();
    const x = across();
    let first = -1;
    let last = -1;
    let n = 0;
    for (const node of strips.children as HTMLCollectionOf<HTMLElement>) {
      const r = node.getBoundingClientRect();
      const on = x ? r.right > box.left + 8 && r.left < box.right - 8 : r.bottom > box.top + 8 && r.top < box.bottom - 8;
      const chip = chips.querySelector<HTMLElement>(`[data-key="${node.dataset.key}"]`);
      if (chip && chip.dataset.inview !== String(on)) chip.dataset.inview = String(on);
      if (on) {
        if (first < 0) first = n;
        last = n;
      }
      n++;
    }
    const pos = x ? strips.scrollLeft : strips.scrollTop;
    const max = x ? strips.scrollWidth - strips.clientWidth : strips.scrollHeight - strips.clientHeight;
    const more = edges(pos, max);
    if ((strips.dataset.more ?? "") !== more) strips.dataset.more = more;
    for (const b of nav.querySelectorAll<HTMLButtonElement>("[data-page]")) {
      const off = b.dataset.page === "-1" ? pos <= 2 : pos >= max - 2;
      if (b.disabled !== off) b.disabled = off;
    }
    setText(nav.querySelector(".fw-mixer-count"), !n ? "" : first === 0 && last === n - 1 ? `All ${n} channels in view` : `Channels ${first + 1} to ${last + 1} of ${n}`);
    const below = edges(panel.scrollTop, panel.scrollHeight - panel.clientHeight);
    if ((panel.dataset.more ?? "") !== below) panel.dataset.more = below;
    const hide = !below.includes("end");
    if (moreBelow.hidden !== hide) moreBelow.hidden = hide;
    const rest = edges(inspector.scrollTop, inspector.scrollHeight - inspector.clientHeight);
    if ((inspector.dataset.more ?? "") !== rest) inspector.dataset.more = rest;
  };
  const queueView = () => {
    if (!viewRaf) viewRaf = requestAnimationFrame(paintView);
  };
  strips.addEventListener("scroll", queueView, { passive: true });
  panel.addEventListener("scroll", queueView, { passive: true });
  inspector.addEventListener("scroll", queueView, { passive: true });
  new ResizeObserver(queueView).observe(inspector);
  new ResizeObserver(queueView).observe(panel);
  new ResizeObserver(queueView).observe(strips);
  const reveal = (id: string) => {
    const node = strips.querySelector<HTMLElement>(`.fw-strip[data-key="${id}"]`);
    if (!node) return;
    const box = strips.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    if (across()) {
      const d = r.left < box.left ? r.left - box.left - 8 : r.right > box.right ? r.right - box.right + 8 : 0;
      if (d) strips.scrollBy({ left: d, behavior: "smooth" });
    } else {
      const d = r.top < box.top ? r.top - box.top - 8 : r.bottom > box.bottom ? r.bottom - box.bottom + 8 : 0;
      if (d) strips.scrollBy({ top: d, behavior: "smooth" });
    }
  };
  nav.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const page = Number(t.closest<HTMLElement>("[data-page]")?.dataset.page ?? 0);
    if (page) {
      if (across()) strips.scrollBy({ left: page * strips.clientWidth * 0.9, behavior: "smooth" });
      else strips.scrollBy({ top: page * strips.clientHeight * 0.9, behavior: "smooth" });
      return;
    }
    const id = t.closest<HTMLElement>(".fw-mixer-chip")?.dataset.key;
    if (!id) return;
    select(id);
    reveal(id);
  });
  onMixerLayout(() => queueView());
  onMixerLayout(applyLayout);
  panel.dataset.tab = "inserts";
  let selected = "";
  const linked = new Set<string>();
  const markLinked = () => {
    for (const node of strips.querySelectorAll<HTMLElement>(".fw-strip[data-kind=\"track\"]")) {
      const on = linked.has(node.dataset.key ?? "");
      if ((node.dataset.linked !== undefined) !== on) {
        if (on) node.dataset.linked = "";
        else delete node.dataset.linked;
      }
      setAttr(node.querySelector(".fw-strip-name"), "title", on ? "Linked: its fader moves with the other linked faders (Cmd or Ctrl-click to unlink)" : "Cmd or Ctrl-click to link this fader with others");
    }
  };
  if (transport) transport.before(panel);
  else host.append(panel);

  const render = (doc: SessionDoc) => {
    if (panel.hidden) return;
    const law = bar.querySelector<HTMLSelectElement>(".fw-mix-panlaw");
    if (law && law.value !== (doc.panLaw ?? "0")) law.value = doc.panLaw ?? "0";
    const items: Strip[] = [
      ...doc.tracks.filter((t) => !t.hidden).map((item) => ({ kind: "track" as const, item })),
      ...(doc.buses ?? []).map((item) => ({ kind: "bus" as const, item })),
      ...(doc.vcas ?? []).map((item) => ({ kind: "vca" as const, item })),
      { kind: "master" as const, item: { id: "master", name: "Master", gainDb: doc.masterGainDb ?? 0, fx: doc.masterFx } },
    ];
    patchList(strips, items, {
      key: (s) => s.item.id,
      create: (s) => {
        const node = stripNode(s.kind);
        updateStrip(node, s, doc);
        return node;
      },
      update: (node, s) => updateStrip(node, s, doc),
    });
    for (const id of linked) if (!doc.tracks.some((t) => t.id === id && !t.hidden)) linked.delete(id);
    markLinked();
    const current = items.find((s) => s.item.id === selected) ?? items[0];
    selected = current.item.id;
    for (const node of strips.children as HTMLCollectionOf<HTMLElement>) {
      const on = node.dataset.key === selected;
      if ((node.dataset.selected !== undefined) !== on) {
        if (on) node.dataset.selected = "";
        else delete node.dataset.selected;
      }
    }
    patchList(chips, items, {
      key: (s) => s.item.id,
      create: () => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "fw-mixer-chip";
        chip.setAttribute("role", "listitem");
        chip.dataset.inview = "true";
        return chip;
      },
      update: () => undefined,
    });
    for (const chip of chips.children as HTMLCollectionOf<HTMLElement>) {
      const item = items.find((s) => s.item.id === chip.dataset.key);
      if (!item) continue;
      setText(chip, item.item.name);
      const color = strips.querySelector<HTMLElement>(`.fw-strip[data-key="${chip.dataset.key}"]`)?.style.getPropertyValue("--fw-strip-color") ?? "";
      if (chip.style.getPropertyValue("--fw-strip-color") !== color) chip.style.setProperty("--fw-strip-color", color);
      setAttr(chip, "aria-current", String(chip.dataset.key === selected));
      setAttr(chip, "title", `${item.item.name}: bring into view and inspect`);
    }
    queueView();
    if (panel.dataset.inspKind !== current.kind) panel.dataset.inspKind = current.kind;
    if (!SECTIONS_OF[current.kind].includes(panel.dataset.tab ?? "")) panel.dataset.tab = SECTIONS_OF[current.kind][0];
    updateInspector(inspector, current, doc, modeOf(selected), panel.dataset.tab ?? "");
  };
  const select = (id: string) => {
    if (id === selected) return;
    selected = id;
    render(engine.get("document"));
  };
  onArm(() => render(engine.get("document")));
  onMonitorChanged(() => render(engine.get("document")));
  engine.subscribe("document", render);

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    toggle.setAttribute("aria-pressed", String(open));
    render(engine.get("document"));
    // docked in an editor too short for the strips, the dock grows to hold them (the dock keeps it under 75 percent of
    // the timeline); what still does not fit is marked at the edge and scrolls
    if (open)
      requestAnimationFrame(() => {
        const dock = panel.closest<HTMLElement>(".fw-dock");
        const short = panel.scrollHeight - panel.clientHeight;
        if (dock && !panel.hidden && short > 4) host.dispatchEvent(new CustomEvent("fw-dock-height", { detail: Math.round(dock.getBoundingClientRect().height + short) }));
      });
  };
  toggle.addEventListener("click", () => setOpen(panel.hidden !== false));
  window.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== "x") return;
    e.preventDefault();
    setOpen(panel.hidden !== false);
  });

  const stripOf = (el: EventTarget | null) => {
    const node = (el as HTMLElement | null)?.closest<HTMLElement>(".fw-strip, .fw-mixer-inspector");
    const id = node?.dataset.key;
    return node && id ? { node, id, bus: node.dataset.kind === "bus" } : null;
  };
  // PT-43, automation modes on a track's fader while playing: Write records it from the start of play, Touch while it
  // is held, Latch from the first touch until stop (holding the last value), Trim offsets the existing automation by the
  // fader's move; at stop each pass replaces the automation in the span it covered, one undo step for all tracks
  type Pass = { mode: string; points: { time: number; value: number }[]; from: number; to: number | null; touching: boolean; touchedOnce: boolean; trimFrom: number; base: { time: number; value: number }[]; staticDb: number };
  const passes = new Map<string, Pass>();
  /** Each fader's value after its last input or release, so a Trim touch measures its offset from where it began. */
  const lastFader = new Map<string, number>();
  const modeOf = (id: string) => panel.querySelector<HTMLSelectElement>(`.fw-strip[data-key="${id}"] .fw-strip-auto`)?.value ?? "read";
  const faderOf = (id: string) => Number(panel.querySelector<HTMLInputElement>(`.fw-strip[data-key="${id}"] .fw-strip-fader`)?.value ?? 0);
  const valueAt = (pts: { time: number; value: number }[], t: number, fallback: number) => {
    if (!pts.length) return fallback;
    if (t <= pts[0].time) return pts[0].value;
    for (let i = 1; i < pts.length; i++) if (t <= pts[i].time) return pts[i - 1].value + ((pts[i].value - pts[i - 1].value) * (t - pts[i - 1].time)) / Math.max(1, pts[i].time - pts[i - 1].time);
    return pts[pts.length - 1].value;
  };
  const passFor = (id: string, mode: string, at: number) => {
    let p = passes.get(id);
    if (!p) {
      const track = engine.get("document").tracks.find((t) => t.id === id);
      p = { mode, points: [], from: at, to: null, touching: false, touchedOnce: false, trimFrom: faderOf(id), base: [...(track?.automation?.volume ?? [])], staticDb: track?.gainDb ?? 0 };
      passes.set(id, p);
    }
    return p;
  };
  const record = (id: string, p: Pass, at: number) => {
    const last = p.points[p.points.length - 1];
    if (last && at - last.time < engine.get("document").sampleRate * 0.02) return;
    const fader = faderOf(id);
    const value = p.mode === "trim" ? valueAt(p.base, at, p.staticDb) + (fader - p.trimFrom) : fader;
    p.points.push({ time: Math.round(at), value: Math.round(value * 100) / 100 });
  };
  panel.addEventListener("dblclick", (e) => {
    const s = stripOf(e.target);
    const busId = (e.target as HTMLElement).closest<HTMLElement>(".fw-send-row")?.dataset.key;
    if (s && busId && (e.target as HTMLElement).classList.contains("fw-send-pan")) engine.dispatch({ type: "set-send-options", trackId: s.id, busId, pan: null });
  });
  panel.addEventListener("input", (e) => {
    const s = stripOf(e.target);
    if (s && (e.target as HTMLElement).classList.contains("fw-strip-trim")) {
      s.node.dataset.dragging = "trim";
      setText(s.node.querySelector('[data-v="trim"]'), dbText(Number((e.target as HTMLInputElement).value)));
    }
    if (s && (e.target as HTMLElement).classList.contains("fw-strip-pan")) setText(s.node.querySelector('[data-v="pan"]'), panText(Number((e.target as HTMLInputElement).value)));
    const sendKey = (e.target as HTMLElement).closest<HTMLElement>(".fw-send-row")?.dataset.key;
    if (s && sendKey && (e.target as HTMLElement).classList.contains("fw-send-level")) s.node.dataset.dragging = `send-${sendKey}`;
    if (!s || !(e.target as HTMLElement).classList.contains("fw-strip-fader")) return;
    s.node.dataset.dragging = "fader";
    const now = Number((e.target as HTMLInputElement).value);
    // the fader's value before this input (the input event comes after the slider has moved)
    const before = lastFader.get(s.id);
    lastFader.set(s.id, now);
    setText(s.node.querySelector(".fw-strip-db"), dbText(now));
    if (linked.has(s.id) && linked.size > 1 && !engine.get("transport").playing) {
      const doc = engine.get("document");
      const delta = now - (doc.tracks.find((t) => t.id === s.id)?.gainDb ?? 0);
      for (const id of linked) {
        if (id === s.id) continue;
        const node = strips.querySelector<HTMLElement>(`.fw-strip[data-key="${id}"]`);
        const other = node?.querySelector<HTMLInputElement>(".fw-strip-fader");
        if (!node || !other || other.disabled) continue;
        const db = Math.max(-60, Math.min(12, (doc.tracks.find((t) => t.id === id)?.gainDb ?? 0) + delta));
        node.dataset.dragging = "fader";
        other.value = String(db);
        setText(node.querySelector(".fw-strip-db"), dbText(db));
      }
    }
    const mode = s.node.dataset.kind === "track" ? modeOf(s.id) : "read";
    const transport = engine.get("transport");
    if (mode === "read" || !transport.playing) return;
    const p = passFor(s.id, mode, transport.positionSamples);
    if (!p.touching) {
      p.touching = true;
      p.to = null;
      if (mode === "trim") p.trimFrom = before ?? p.staticDb;
      if (!p.touchedOnce && mode !== "write") p.from = transport.positionSamples;
      p.touchedOnce = true;
    }
    record(s.id, p, transport.positionSamples);
  });
  let wasPlaying = false;
  engine.subscribe("transport", () => {
    const transport = engine.get("transport");
    const doc = engine.get("document");
    if (transport.playing) {
      if (!wasPlaying) for (const t of doc.tracks) if (modeOf(t.id) === "write") passFor(t.id, "write", transport.positionSamples);
      for (const [id, p] of passes) if (p.mode === "write" || (p.mode === "latch" && p.touchedOnce) || p.touching) record(id, p, transport.positionSamples);
    } else if (wasPlaying && passes.size) {
      const commands = [...passes.entries()].flatMap(([id, p]) => {
        const end = p.to ?? transport.positionSamples;
        const kept = p.base.filter((q) => q.time < p.from || q.time > end);
        const written = p.points.filter((q) => q.time >= p.from && q.time <= end);
        if (!written.length) return [];
        return [{ type: "set-automation" as const, trackId: id, param: "volume" as const, points: [...kept, ...written].sort((a, b) => a.time - b.time) }];
      });
      passes.clear();
      if (commands.length) engine.dispatch({ type: "batch", commands });
    }
    wasPlaying = transport.playing;
  });
  panel.addEventListener("change", (e) => {
    const s = stripOf(e.target);
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (!s) return;
    if (el.classList.contains("fw-strip-fader")) {
      delete s.node.dataset.dragging;
      lastFader.set(s.id, Number(el.value));
      const pass = s.node.dataset.kind === "track" ? passes.get(s.id) : undefined;
      if (pass) {
        // PT-43: the fader was recording: Touch and Trim stop writing at release, Latch keeps the last value until stop
        pass.touching = false;
        if (pass.mode === "touch" || pass.mode === "trim") pass.to = engine.get("transport").positionSamples;
        return;
      }
      const gainDb = Number(el.value);
      if (linked.has(s.id) && linked.size > 1) {
        const doc = engine.get("document");
        const delta = gainDb - (doc.tracks.find((t) => t.id === s.id)?.gainDb ?? 0);
        const commands = doc.tracks
          .filter((t) => linked.has(t.id) && (t.id === s.id || !(t.automation?.volume?.length && t.autoOff !== true)))
          .map((t) => ({ type: "set-track-gain" as const, trackId: t.id, gainDb: t.id === s.id ? gainDb : Math.round(Math.max(-60, Math.min(12, t.gainDb + delta)) * 10) / 10 }));
        for (const id of linked) if (id !== s.id) delete strips.querySelector<HTMLElement>(`.fw-strip[data-key="${id}"]`)?.dataset.dragging;
        engine.dispatch({ type: "batch", commands, label: `Moved ${commands.length} faders together` });
        return;
      }
      if (s.node.dataset.kind === "master") engine.dispatch({ type: "set-master-gain", gainDb });
      else if (s.node.dataset.kind === "vca") engine.dispatch({ type: "set-vca-gain", vcaId: s.id, gainDb });
      else engine.dispatch(s.bus ? { type: "set-bus-gain", busId: s.id, gainDb } : { type: "set-track-gain", trackId: s.id, gainDb });
    } else if (el.classList.contains("fw-strip-pan")) {
      const pan = Number(el.value);
      engine.dispatch(s.bus ? { type: "set-bus-pan", busId: s.id, pan } : { type: "set-track-pan", trackId: s.id, pan });
    } else if (el.classList.contains("fw-strip-send")) {
      if (el.value) engine.dispatch({ type: "set-track-send", trackId: s.id, busId: el.value, gainDb: -12 });
    } else if (el.classList.contains("fw-send-level") || el.classList.contains("fw-send-pan")) {
      const busId = el.closest<HTMLElement>(".fw-send-row")?.dataset.key;
      if (!busId) return;
      delete s.node.dataset.dragging;
      if (el.classList.contains("fw-send-level")) engine.dispatch({ type: "set-track-send", trackId: s.id, busId, gainDb: Number(el.value) });
      else engine.dispatch({ type: "set-send-options", trackId: s.id, busId, pan: Number(el.value) });
    } else if (el.classList.contains("fw-strip-bus-out")) {
      engine.dispatch({ type: "route-bus", busId: s.id, to: el.value || null });
    } else if (el.classList.contains("fw-strip-trim")) {
      delete s.node.dataset.dragging;
      engine.dispatch({ type: "set-track-trim", trackId: s.id, trimDb: Number(el.value) });
    } else if (el.classList.contains("fw-strip-auto")) {
      // Off is kept in the document (the export plays it too); Read and the recording modes live in the strip
      const doc = engine.get("document");
      const track = doc.tracks.find((t) => t.id === s.id);
      if (!track) return;
      if (!!track.autoOff !== (el.value === "off")) engine.dispatch({ type: "set-track-automation-off", trackId: s.id, off: el.value === "off" });
      else render(doc);
    } else if (el.classList.contains("fw-insp-add")) {
      const info = PROCESSOR_BY_ID.get(el.value);
      el.value = "";
      if (info) setFx(s.node.dataset.kind, s.id, (fx) => [...fx, { kind: "processor", id: info.id, values: processorValues(info, undefined) }]);
    } else if (el.classList.contains("fw-strip-out")) {
      engine.dispatch({ type: "route-track", trackId: s.id, busId: el.value || null });
    } else if (el.classList.contains("fw-strip-vca")) {
      engine.dispatch({ type: "assign-vca", trackId: s.id, vcaId: el.value || null });
    }
  });
  const fxOf = (kind: string | undefined, id: string): TrackFx[] => {
    const doc = engine.get("document");
    return (kind === "master" ? doc.masterFx : kind === "bus" ? doc.buses?.find((b) => b.id === id)?.fx : doc.tracks.find((t) => t.id === id)?.fx) ?? [];
  };
  const setFx = (kind: string | undefined, id: string, fn: (fx: TrackFx[]) => TrackFx[]) => {
    const fx = fn([...fxOf(kind, id)]);
    if (kind === "master") engine.dispatch({ type: "set-master-fx", fx });
    else if (kind === "bus") engine.dispatch({ type: "set-bus-fx", busId: id, fx });
    else if (kind === "track") engine.dispatch({ type: "set-track-fx", trackId: id, fx });
  };
  panel.addEventListener("click", (e) => {
    const s = stripOf(e.target);
    if (s && s.node !== inspector) select(s.id);
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!s || !button) return;
    const kind = s.node.dataset.kind;
    if (button.dataset.inspTab) {
      panel.dataset.tab = button.dataset.inspTab;
      render(engine.get("document"));
      return;
    }
    if (button.dataset.autoMode) {
      const mode = panel.querySelector<HTMLSelectElement>(`.fw-strip[data-key="${s.id}"] .fw-strip-auto`);
      if (mode && mode.value !== button.dataset.autoMode) {
        mode.value = button.dataset.autoMode;
        mode.dispatchEvent(new Event("change", { bubbles: true }));
      }
      render(engine.get("document"));
      return;
    }
    const fxRowEl = button.closest<HTMLElement>(".fw-insp-fx-row");
    if (fxRowEl) {
      const i = [...(fxRowEl.parentElement?.children ?? [])].indexOf(fxRowEl);
      if (button.classList.contains("fw-insp-fx-on")) setFx(kind, s.id, (fx) => fx.map((f, j) => (j === i ? { ...f, bypass: !f.bypass } : f)));
      else if (button.classList.contains("fw-insp-fx-remove")) setFx(kind, s.id, (fx) => fx.filter((_, j) => j !== i));
      return;
    }
    if (button.classList.contains("fw-strip-byp")) {
      const anyOn = fxOf(kind, s.id).some((f) => !f.bypass);
      setFx(kind, s.id, (fx) => fx.map((f) => ({ ...f, bypass: anyOn })));
      return;
    }
    if (button.classList.contains("fw-strip-rec")) {
      if (e.shiftKey) toggleArmed(s.id);
      else setArmedTrack(isArmed(s.id) && armedTracks().length === 1 ? null : s.id);
      return;
    }
    if (button.classList.contains("fw-strip-in")) {
      setTrackMonitor(s.id, !trackMonitor(s.id));
      return;
    }
    if (button.classList.contains("fw-strip-clip")) {
      if (button.dataset.clip !== "false") button.dataset.clip = "false";
      return;
    }
    const on = button.getAttribute("aria-pressed") !== "true";
    const vca = s.node.dataset.kind === "vca";
    const sendKey = button.closest<HTMLElement>(".fw-send-row")?.dataset.key;
    if (sendKey) {
      if (button.classList.contains("fw-send-remove")) engine.dispatch({ type: "set-track-send", trackId: s.id, busId: sendKey, gainDb: null });
      else if (button.classList.contains("fw-send-pre")) engine.dispatch({ type: "set-send-options", trackId: s.id, busId: sendKey, pre: on });
      else if (button.classList.contains("fw-send-mute")) engine.dispatch({ type: "set-send-options", trackId: s.id, busId: sendKey, mute: on });
      return;
    }
    if (button.classList.contains("fw-strip-coalesce")) {
      if (vca) engine.dispatch({ type: "coalesce-vca", vcaId: s.id });
      return;
    }
    if (button.classList.contains("fw-strip-remove")) {
      if (vca) engine.dispatch({ type: "remove-vca", vcaId: s.id });
      else if (s.bus) engine.dispatch({ type: "remove-bus", busId: s.id });
      return;
    }
    if (button.classList.contains("fw-strip-mute")) {
      if (vca) engine.dispatch({ type: "set-vca-mute", vcaId: s.id, mute: on });
      else engine.dispatch(s.bus ? { type: "set-bus-mute", busId: s.id, mute: on } : { type: "set-track-mute", trackId: s.id, mute: on });
    } else if (button.classList.contains("fw-strip-solo") && !s.bus && !vca) {
      if (e.metaKey || e.ctrlKey) engine.dispatch({ type: "set-track-solo-safe", trackId: s.id, soloSafe: button.dataset.safe !== "true" });
      else if (e.altKey) engine.dispatch({ type: "set-track-solo", trackId: s.id, solo: true, exclusive: true });
      else engine.dispatch({ type: "set-track-solo", trackId: s.id, solo: on });
    } else if (button.classList.contains("fw-strip-phase") && !s.bus && !vca) engine.dispatch({ type: "set-track-invert", trackId: s.id, invert: on });
  });
  panel.addEventListener("click", (e) => {
    const name = (e.target as HTMLElement).closest(".fw-strip-name");
    const s = stripOf(e.target);
    if (!name || !s || s.node.dataset.kind !== "track" || !(e.metaKey || e.ctrlKey)) return;
    if (linked.has(s.id)) linked.delete(s.id);
    else linked.add(s.id);
    markLinked();
  });

  const shown = new Map<string, number[]>();
  let lastTime = performance.now();
  const drive = (key: string, selector: string, pair: number[], silent: boolean, fall: number) => {
    const previous = shown.get(key) ?? [-Infinity, -Infinity];
    const next = pair.map((peak, c) => (silent ? -Infinity : Math.max(peak > 0 ? 20 * Math.log10(peak) : -Infinity, (previous[c] ?? -Infinity) - fall)));
    shown.set(key, next);
    const bars = panel.querySelectorAll<HTMLElement>(selector);
    next.forEach((db, c) => {
      const bar = bars[c];
      if (!bar) return;
      const transform = `scaleX(${Math.max(0, Math.min(1, (db + 60) / 60)).toFixed(3)})`;
      if (bar.style.transform !== transform) bar.style.transform = transform;
    });
  };
  // PLAN_v13 S2: a strip's peak hold marks its highest peak for 2 s, then falls at 20 dB/s; its clip latch lights at
  // 0 dBFS and stays lit until clicked
  const holds = new Map<string, { db: number; at: number }[]>();
  const marked = new WeakMap<HTMLElement, string>();
  const hold = (key: string, pair: number[], now: number, fall: number) => {
    const node = panel.querySelector<HTMLElement>(`.fw-strip[data-key="${key}"]`);
    if (!node) return;
    const stopped = !engine.get("transport").playing && pair.every((p) => p === 0);
    const previous = holds.get(key) ?? [];
    const next = pair.map((peak, c) => {
      const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
      const p = previous[c] ?? { db: -Infinity, at: now };
      if (stopped) return { db: -Infinity, at: now };
      if (db >= p.db) return { db, at: now };
      return now - p.at < 2000 ? p : { db: Math.max(db, p.db - fall), at: p.at };
    });
    holds.set(key, next);
    node.querySelectorAll<HTMLElement>(".fw-strip-meter > .fw-out-track > .fw-out-hold").forEach((mark, c) => {
      const db = next[c]?.db ?? -Infinity;
      const transform = `translateX(${((Math.max(0, Math.min(1, (db + 60) / 60)) - 1) * 100).toFixed(1)}%)`;
      if (marked.get(mark) !== transform) {
        marked.set(mark, transform);
        mark.style.transform = transform;
      }
      const on = String(db > -60);
      if (mark.dataset.on !== on) mark.dataset.on = on;
    });
    const clip = node.querySelector<HTMLElement>(".fw-strip-clip");
    if (clip && pair.some((p) => p >= 1) && clip.dataset.clip !== "true") clip.dataset.clip = "true";
  };
  // PT-38, AA-11: the 5.1 bus's six channels (L R C LFE Ls Rs) on the master strip while it plays, from the core's own
  // six-channel peaks; hidden when the session plays plain stereo
  let layoutRows: LayoutRow[] | null = null;
  void layoutTable().then((rows) => (layoutRows = rows));
  let lastSurround = performance.now();
  player.onSurroundLevel((six) => {
    // PT-42: an ambisonic session meters its four channels, W Y Z X
    const format = engine.get("document").spatialFormat ?? "5.1";
    const foa = format === "foa";
    // S16: the session layout's channel names from the core's table (the first six shown on the strip)
    const names = foa ? ["W", "Y", "Z", "X"] : (layoutRows?.find((r) => r.id === LAYOUT_IDS[format])?.channels.map((c) => c.name) ?? ["L", "R", "C", "LFE", "Ls", "Rs"]);
    const tracks = panel.querySelectorAll<HTMLElement>('.fw-strip[data-kind="master"] .fw-out-51');
    tracks.forEach((t, i) => {
      const show = !!six && i < names.length;
      if (t.hidden === show) t.hidden = !show;
      const title = i < names.length ? `${foa ? "Ambisonic" : format} ${names[i]}` : "";
      if (t.title !== title) t.title = title;
    });
    const now = performance.now();
    const fall = ((now - lastSurround) / 1000) * 20;
    lastSurround = now;
    drive("master51", '.fw-strip[data-kind="master"] .fw-out-51 .fw-out-bar', six ?? [0, 0, 0, 0, 0, 0], !six, fall);
  });
  player.onOutputLevel((left, right, tracks, _loudness, buses) => {
    const now = performance.now();
    const fall = ((now - lastTime) / 1000) * 20;
    lastTime = now;
    drive("master", '.fw-strip[data-kind="master"] .fw-strip-meter .fw-out-bar', [left, right], left === 0 && right === 0, fall);
    hold("master", [left, right], now, fall);
    engine.get("document").tracks.forEach((track, i) => hold(track.id, [tracks[2 * i] ?? 0, tracks[2 * i + 1] ?? 0], now, fall));
    // The core meters buses in plan order, which leaves muted buses out; walk the document's buses the same way.
    let k = 0;
    for (const bus of engine.get("document").buses ?? []) {
      const live = !bus.mute;
      const pair: [number, number] = live ? [buses[2 * k] ?? 0, buses[2 * k + 1] ?? 0] : [0, 0];
      if (live) k++;
      drive(bus.id, `.fw-strip[data-key="${bus.id}"] .fw-strip-meter .fw-out-bar`, pair, !live || buses.length === 0, fall);
      hold(bus.id, pair, now, fall);
    }
  });
}
