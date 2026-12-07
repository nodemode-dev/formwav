import type { Engine } from "../engine";
import type { MidiMapping, MidiTarget, SessionDoc } from "../engine/document";
import { INSTRUMENT_PARAMS, isInstrumentKind } from "../engine/instruments";
import { setText } from "../vendor/nodemode/dom-stable";
import { learnNext } from "./midi-learn";
import { clockSettings, setClockSettings } from "./midi-out";
import { midiOutputs } from "./midi-ports";

/**
 * P2: Settings > MIDI…: where the session's clock goes and which device's clock the transport follows (kept by this
 * browser), and the controllers learned to move the session's values (kept in the session, set-midi-map). Built once;
 * the selects keep their options by value and the list keeps a row per controller, patched in place.
 */
const TARGET_WORDS: Record<Exclude<MidiTarget["kind"], "instrument" | "master-gain">, string> = { "track-gain": "Fader", "track-pan": "Pan", "track-mute": "Mute", "track-solo": "Solo" };
const MASTER_FADER = { value: JSON.stringify({ kind: "master-gain" }), label: "Fader" };

async function midiInputs(): Promise<string[]> {
  const ask = (navigator as Navigator & { requestMIDIAccess?: () => Promise<{ inputs: Map<string, { name?: string | null; id: string }> }> }).requestMIDIAccess;
  if (typeof ask === "function") {
    try {
      const a = await ask.call(navigator);
      return [...a.inputs.values()].map((i) => i.name || i.id);
    } catch {
      return [];
    }
  }
  try {
    const res = await fetch("/api/midi/devices");
    return res.ok ? ((await res.json()) as { devices: string[] }).devices : [];
  } catch {
    return [];
  }
}

function fill(select: HTMLSelectElement, values: string[], keep: string): void {
  const want = ["", ...values, ...(keep && !values.includes(keep) ? [keep] : [])];
  const have = [...select.options].map((o) => o.value);
  if (have.join("\n") !== want.join("\n")) {
    for (const o of [...select.options]) if (!want.includes(o.value)) o.remove();
    want.forEach((v, i) => {
      if (have.includes(v)) return;
      const o = document.createElement("option");
      o.value = v;
      o.textContent = v;
      o.setAttribute("translate", "no");
      select.insertBefore(o, select.options[i] ?? null);
    });
  }
  if (select.value !== keep) select.value = keep;
}

function targetsOf(doc: SessionDoc): { group: string; items: { value: string; label: string }[] }[] {
  const out = [{ group: "", items: [MASTER_FADER] }];
  for (const t of doc.tracks) {
    const items = (Object.keys(TARGET_WORDS) as (keyof typeof TARGET_WORDS)[]).map((k) => ({ value: JSON.stringify({ kind: k, trackId: t.id }), label: TARGET_WORDS[k] }));
    const inst = t.instrument;
    if (inst && isInstrumentKind(inst.kind)) for (const p of INSTRUMENT_PARAMS[inst.kind]) items.push({ value: JSON.stringify({ kind: "instrument", trackId: t.id, param: p.id }), label: p.name });
    out.push({ group: t.name, items });
  }
  return out;
}

export function mountMidiSettings(host: HTMLElement, engine: Engine): void {
  const dialog = document.createElement("dialog");
  dialog.className = "fw-export-dialog fw-midi-dialog";
  dialog.innerHTML = `<form method="dialog">
  <h2 class="fw-dialog-title">MIDI</h2>
  <label class="fw-field"><span>Send clock to</span><select data-m="out" aria-label="Send clock to"><option value="">Off</option></select></label>
  <label class="fw-field"><span>Follow clock from</span><select data-m="follow" aria-label="Follow clock from"><option value="">Off</option></select></label>
  <p class="fw-empty-note fw-midi-tempo" data-m="tempo">The clock carries the session's tempo, start, stop and song position. Following, the transport starts, stops and moves with the other device.</p>
  <h3 class="fw-midi-sub">Controllers</h3>
  <ol class="fw-cloud-list fw-midi-maps" aria-label="Learned controllers" data-m="maps" data-empty="No controller learned yet"></ol>
  <div class="fw-dialog-actions fw-midi-learn"><select data-m="track" aria-label="The track the controller moves"></select><select data-m="what" aria-label="What the controller moves"></select><button type="button" class="fw-ibtn" data-m="learn">Learn</button></div>
  <p class="fw-empty-note fw-cloud-note" data-m="say" aria-live="polite"></p>
  <div class="fw-dialog-actions"><button type="submit" class="fw-ibtn" value="close">Close</button></div>
</form>`;
  host.append(dialog);
  const m = <T extends HTMLElement>(n: string) => dialog.querySelector<T>(`[data-m="${n}"]`) as T;
  const out = m<HTMLSelectElement>("out");
  const follow = m<HTMLSelectElement>("follow");
  const trackSel = m<HTMLSelectElement>("track");
  const what = m<HTMLSelectElement>("what");
  const learn = m<HTMLButtonElement>("learn");
  const say = m<HTMLElement>("say");
  const maps = m<HTMLOListElement>("maps");

  const refreshDevices = async () => {
    const s = clockSettings();
    const [outs, ins] = await Promise.all([midiOutputs(), midiInputs()]);
    fill(out, outs, s.out);
    fill(follow, ins, s.follow);
  };
  const saveClock = () => setClockSettings({ out: out.value, follow: follow.value });
  out.addEventListener("change", saveClock);
  follow.addEventListener("change", saveClock);
  document.addEventListener("fw-midi-clock-tempo", (e) => {
    if (dialog.open) setText(m("tempo"), `Tempo heard: ${(e as CustomEvent<{ bpm: number }>).detail.bpm} BPM`);
  });

  // the track (Master first, then the session's tracks by name) and what of it the controller moves, each kept by value
  const keyed = (select: HTMLSelectElement, items: { value: string; label: string; name?: boolean }[]) => {
    const keep = select.value;
    const sig = JSON.stringify(items);
    if (select.dataset.sig === sig) return;
    select.dataset.sig = sig;
    select.replaceChildren(
      ...items.map((it) => {
        const o = document.createElement("option");
        o.value = it.value;
        o.textContent = it.label;
        if (it.name) o.setAttribute("translate", "no");
        return o;
      }),
    );
    if (items.some((it) => it.value === keep)) select.value = keep;
  };
  const drawTargets = (doc: SessionDoc) => {
    if (document.activeElement === trackSel || document.activeElement === what) return;
    const groups = targetsOf(doc);
    keyed(trackSel, [{ value: "", label: "Master" }, ...doc.tracks.map((t) => ({ value: t.id, label: t.name, name: true }))]);
    const group = trackSel.value ? groups.find((g, i) => i > 0 && doc.tracks[i - 1]?.id === trackSel.value) : groups[0];
    keyed(what, group?.items ?? groups[0].items);
  };
  trackSel.addEventListener("change", () => drawTargets(engine.get("document")));

  const labelOf = (doc: SessionDoc, t: MidiTarget): [string, string] => {
    if (t.kind === "master-gain") return ["", "Master fader"];
    const track = doc.tracks.find((x) => x.id === t.trackId);
    if (t.kind === "instrument") {
      const inst = track?.instrument;
      const p = inst && isInstrumentKind(inst.kind) ? INSTRUMENT_PARAMS[inst.kind].find((q) => q.id === t.param) : undefined;
      return [track?.name ?? "", p?.name ?? t.param];
    }
    return [track?.name ?? "", TARGET_WORDS[t.kind]];
  };
  const rows = new Map<string, HTMLLIElement>();
  const drawMaps = (doc: SessionDoc) => {
    const list = doc.midiMap ?? [];
    const keys = new Set(list.map((x) => `${x.channel}:${x.controller}`));
    for (const [k, li] of rows) if (!keys.has(k)) {
      li.remove();
      rows.delete(k);
    }
    for (const x of list) {
      const k = `${x.channel}:${x.controller}`;
      let li = rows.get(k);
      if (!li) {
        li = document.createElement("li");
        li.className = "fw-midi-map";
        li.innerHTML = `<span data-r="cc"></span> <span data-r="track" translate="no"></span> <span data-r="what"></span><button type="button" class="fw-ibtn" data-remove="${k}">Remove</button>`;
        maps.append(li);
        rows.set(k, li);
      }
      const [track, what] = labelOf(doc, x.target);
      setText(li.querySelector<HTMLElement>('[data-r="cc"]') as HTMLElement, `Controller ${x.controller} on channel ${x.channel + 1}:`);
      setText(li.querySelector<HTMLElement>('[data-r="track"]') as HTMLElement, track);
      setText(li.querySelector<HTMLElement>('[data-r="what"]') as HTMLElement, what);
    }
  };
  maps.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-remove]");
    if (!b) return;
    const doc = engine.get("document");
    engine.dispatch({ type: "set-midi-map", mappings: (doc.midiMap ?? []).filter((x) => `${x.channel}:${x.controller}` !== b.dataset.remove) });
  });

  const stopLearning = () => {
    learnNext(null);
    setText(learn, "Learn");
    learn.setAttribute("aria-pressed", "false");
  };
  learn.addEventListener("click", () => {
    if (learn.getAttribute("aria-pressed") === "true") {
      stopLearning();
      setText(say, "");
      return;
    }
    let chosen: MidiTarget;
    try {
      chosen = JSON.parse(what.value) as MidiTarget;
    } catch {
      return;
    }
    learn.setAttribute("aria-pressed", "true");
    setText(learn, "Move a control…");
    setText(say, "Move a knob, fader or wheel on your MIDI controller");
    learnNext((channel, controller) => {
      stopLearning();
      const doc = engine.get("document");
      const next: MidiMapping[] = [...(doc.midiMap ?? []).filter((x) => !(x.channel === channel && x.controller === controller)), { channel, controller, target: chosen }];
      engine.dispatch({ type: "set-midi-map", mappings: next });
      setText(say, `Learned controller ${controller} on channel ${channel + 1}`);
    });
  });
  dialog.addEventListener("close", stopLearning);

  engine.subscribe("document", (doc) => {
    drawTargets(doc);
    drawMaps(doc);
  });
  drawTargets(engine.get("document"));
  drawMaps(engine.get("document"));

  const item = document.createElement("button");
  item.className = "fw-ibtn";
  item.type = "button";
  item.setAttribute("role", "menuitem");
  item.dataset.action = "midi";
  item.innerHTML = "<span>MIDI…</span>";
  const devices = host.querySelector(".fw-settings-pop [data-action=\"devices\"]");
  if (devices) devices.after(item);
  else host.querySelector(".fw-settings-pop")?.append(item);
  item.addEventListener("click", () => {
    if (!dialog.open) dialog.showModal();
    setText(say, "");
    void refreshDevices();
  });
}
