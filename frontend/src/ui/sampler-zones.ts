import type { Engine } from "../engine";
import { cleanZones, type Instrument, type SamplerZone, type Track } from "../engine/document";
import { noteName } from "../engine/midi";
import { setText } from "../vendor/nodemode/dom-stable";

/**
 * v2.38.0, issue #34: the multi-sample sampler's controls in the inspector's instrument row. Load SF2 or SFZ… takes a
 * SoundFont (its presets offered in the Preset select), an SFZ with its sample files chosen with it, or a few audio
 * files, each a zone around the key its name gives (C4, F#2; middle C when it names none). Zones… opens the zones as a
 * table: the sample, its root, the keys and velocities it plays for, tuning, gain and loop, each change one undo step,
 * the track's note clips rendered again after a pause. A track with zones shows how many and where they came from in
 * place of the single sample and its root.
 */

type Presets = { index: number; name: string; bank: number; program: number }[];
type Loaded = { name: string; zones: SamplerZone[]; release: number; skipped?: number; presets?: Presets; preset?: number };

const AUDIO = /\.(wav|flac|aiff?|ogg|mp3)$/i;
const NOTE = /(?:^|[^a-z])([a-g])([#b]?)(-?\d)(?![\d])/i;

/** The key a file's name gives (C4 is 60), or null. */
export function keyFromName(name: string): number | null {
  const m = NOTE.exec(name.replace(/\.[^.]+$/, ""));
  if (!m) return null;
  const base = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[m[1].toLowerCase() as "c"];
  const key = base + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12 * (Number(m[3]) + 1);
  return key >= 0 && key <= 127 ? key : null;
}

/** Zones for samples at roots: each from halfway to the root below to halfway to the root above. */
export function zonesAround(samples: { media: string; root: number; name: string }[]): SamplerZone[] {
  const sorted = [...samples].sort((a, b) => a.root - b.root);
  return sorted.map((s, i) => {
    const lo = i === 0 ? 0 : Math.floor((sorted[i - 1].root + s.root) / 2) + 1;
    const hi = i === sorted.length - 1 ? 127 : Math.floor((s.root + sorted[i + 1].root) / 2);
    return { media: s.media, root: s.root, lo: Math.min(lo, s.root), hi: Math.max(hi, s.root), velLo: 1, velHi: 127, name: s.name };
  });
}

export async function upload(file: File): Promise<string> {
  const res = await fetch("/api/media", { method: "POST", body: file, headers: { "X-Filename": encodeURIComponent(file.name) } });
  const body = (await res.json().catch(() => ({}))) as { id?: string; detail?: string };
  if (!res.ok || !body.id) throw new Error(body.detail ?? `${file.name} could not be imported`);
  return body.id;
}

async function asJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { detail?: string };
  if (!res.ok) throw new Error(typeof body.detail === "string" ? body.detail : `the engine answered ${res.status}`);
  return body;
}

export function mountSamplerZones(opts: { host: HTMLElement; body: HTMLElement; engine: Engine; notice: HTMLElement | null; track: () => Track | null; rerender: (trackId: string) => Promise<void> }): { sync(track: Track): void } {
  const { host, body, engine, notice, track, rerender } = opts;
  const q = <T extends HTMLElement>(sel: string) => body.querySelector<T>(sel);
  const loadButton = q<HTMLButtonElement>("[data-sampler-load]");
  const zonesButton = q<HTMLButtonElement>("[data-sampler-zones]");
  const fileInput = q<HTMLInputElement>("[data-sampler-file]");
  const presetSel = q<HTMLSelectElement>("[data-sampler-preset]");
  const note = q<HTMLElement>(".fw-sampler-zones-note");
  // a SoundFont loaded this session, by track, so another of its presets can be chosen without choosing the file again
  const soundfonts = new Map<string, { file: File; presets: Presets; preset: number }>();
  let renderTimer = 0;

  // a notice for work under way, written only if the work is still going 400 ms on: a quick load says only what it
  // did, so the notice (and its toast) never changes twice in a moment
  let waitTimer = 0;
  const waiting = (text: string) => {
    window.clearTimeout(waitTimer);
    waitTimer = window.setTimeout(() => setText(notice, text), 400);
  };
  const say = (text: string) => {
    window.clearTimeout(waitTimer);
    setText(notice, text);
  };
  const sampler = (t: Track | null) => (t?.instrument?.kind === "sampler" ? t.instrument : null);
  const apply = (trackId: string, patch: { zones: SamplerZone[]; release?: number; name?: string; attack?: number }, later = false) => {
    const t = engine.get("document").tracks.find((x) => x.id === trackId);
    const had = sampler(t ?? null);
    const next: Instrument = { kind: "sampler", media: had?.media ?? "", root: had?.root ?? 60, ...(patch.zones.length ? { zones: patch.zones, attack: patch.attack ?? had?.attack ?? 0.002, release: patch.release ?? had?.release ?? 0.3, ...(patch.name ?? had?.name ? { name: patch.name ?? had?.name } : {}) } : {}) };
    engine.dispatch({ type: "set-track-instrument", trackId, instrument: next });
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(() => void rerender(trackId), later ? 700 : 0);
  };

  const loaded = (t: Track, got: Loaded, message?: string) => {
    apply(t.id, { zones: cleanZones(got.zones), release: got.release, name: got.name });
    const missing = got.skipped ? ` (${got.skipped} left out)` : "";
    say(message ?? `Loaded ${got.zones.length} zone${got.zones.length === 1 ? "" : "s"}${missing}`);
  };

  const loadSoundFont = async (t: Track, file: File, preset?: number) => {
    waiting("Loading the SoundFont…");
    const got = await asJson<Loaded>(await fetch(`/api/midi/soundfont${preset === undefined ? "" : `?preset=${preset}`}`, { method: "POST", body: file, headers: { "X-Filename": encodeURIComponent(file.name) } }));
    soundfonts.set(t.id, { file, presets: got.presets ?? [], preset: got.preset ?? 0 });
    loaded(t, got);
  };

  const loadFiles = async (files: File[]) => {
    const t = track();
    if (!t) return;
    const sf2 = files.find((f) => /\.sf2$/i.test(f.name));
    const sfz = files.find((f) => /\.sfz$/i.test(f.name));
    try {
      if (sf2) return await loadSoundFont(t, sf2);
      if (sfz) {
        const text = await sfz.text();
        const { samples } = await asJson<{ samples: string[] }>(await fetch("/api/midi/sfz/samples", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) }));
        const byName = new Map(files.map((f) => [f.name.toLowerCase(), f]));
        const media: Record<string, string> = {};
        let absent = 0;
        waiting("Importing the SFZ's samples…");
        for (const path of samples) {
          const file = byName.get(path.split("/").pop()?.toLowerCase() ?? "");
          if (file) media[path] = await upload(file);
          else absent++;
        }
        const got = await asJson<Loaded>(await fetch("/api/midi/sfz", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, name: sfz.name.replace(/\.sfz$/i, ""), media }) }));
        loaded(t, got, absent ? `Loaded ${got.zones.length} zones: choose the SFZ with its ${absent} other sample file${absent === 1 ? "" : "s"} to play every region` : undefined);
        return;
      }
      const audio = files.filter((f) => AUDIO.test(f.name));
      if (!audio.length) {
        setText(notice, "Choose a .sf2 file, an .sfz with its samples, or audio files");
        return;
      }
      waiting("Importing the samples…");
      const samples = [];
      for (const f of audio) samples.push({ media: await upload(f), root: keyFromName(f.name) ?? 60, name: f.name.replace(/\.[^.]+$/, "") });
      // the files' own names, as the zones' source (the user's words, shown untranslated)
      apply(t.id, { zones: zonesAround(samples), name: samples.map((s) => s.name).join(", ").slice(0, 120) });
      say(`Loaded ${samples.length} zone${samples.length === 1 ? "" : "s"}`);
    } catch (err) {
      say(`Could not load the instrument: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  loadButton?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    if (files.length) void loadFiles(files);
  });
  presetSel?.addEventListener("change", () => {
    const t = track();
    const sf = t ? soundfonts.get(t.id) : undefined;
    const preset = Number(presetSel.value);
    if (!t || !sf || !Number.isInteger(preset) || preset === sf.preset) return;
    void loadSoundFont(t, sf.file, preset).catch((err) => say(`Could not load the preset: ${err instanceof Error ? err.message : String(err)}`));
  });

  // ---- the zones table ----
  const dialog = document.createElement("dialog");
  dialog.className = "fw-export-dialog fw-zones-dialog";
  // novalidate: a SoundFont's values (a gain of -2.8 dB, a tuning of -15 cents) are off the fields' steps, and Close
  // must still close
  dialog.innerHTML = `<form method="dialog" novalidate>
  <h2 class="fw-dialog-title">Sampler zones</h2>
  <p class="fw-empty-note" data-z="about">Each zone plays its sample for the keys and velocities between its low and high ends, re-pitched from its root. Every zone a note falls in sounds.</p>
  <div class="fw-zones-scroll"><table class="fw-zones-table"><thead><tr><th scope="col">Sample</th><th scope="col">Root</th><th scope="col">Keys</th><th scope="col" title="Velocities from and to">Velocity</th><th scope="col" title="Cents">Tune</th><th scope="col">Gain dB</th><th scope="col">Loop</th><th scope="col" title="The loop's first and last sample">Loop from and to</th><th scope="col" aria-label="Remove"></th></tr></thead><tbody data-z="rows"></tbody></table></div>
  <label class="fw-field"><span>Attack s</span><input type="number" min="0" max="10" step="0.001" data-z="attack"></label>
  <label class="fw-field"><span>Release s</span><input type="number" min="0" max="20" step="0.01" data-z="release"></label>
  <div class="fw-dialog-actions"><button type="button" class="fw-ibtn" data-z="add">Add zone</button><button type="button" class="fw-ibtn" data-z="clear" title="Back to one sample and its root">Clear zones</button><button type="submit" class="fw-ibtn" value="close">Close</button></div>
</form>`;
  host.append(dialog);
  const z = <T extends HTMLElement>(n: string) => dialog.querySelector<T>(`[data-z="${n}"]`) as T;
  const rows = z<HTMLTableSectionElement>("rows");
  let shown = "";

  const num = (key: string, min: number, max: number, step: number, label: string) => `<input type="number" min="${min}" max="${max}" step="${step}" data-k="${key}" aria-label="${label}">`;
  const rowHtml = `<td><select data-k="media" aria-label="Sample" translate="no"></select></td><td>${num("root", 0, 127, 1, "Root key")}</td><td><div class="fw-zones-pair">${num("lo", 0, 127, 1, "Lowest key")}${num("hi", 0, 127, 1, "Highest key")}</div></td><td><div class="fw-zones-pair">${num("velLo", 0, 127, 1, "Lowest velocity")}${num("velHi", 0, 127, 1, "Highest velocity")}</div></td><td>${num("tune", -1200, 1200, 1, "Tune, cents")}</td><td>${num("gainDb", -96, 24, 0.5, "Gain, dB")}</td><td><select data-k="loopMode" aria-label="Loop"><option value="0">None</option><option value="1">Always</option><option value="3">While held</option></select></td><td><div class="fw-zones-pair">${num("loopStart", 0, 1e9, 1, "Loop start, samples")}${num("loopEnd", 0, 1e9, 1, "Loop end, samples")}</div></td><td><button type="button" class="fw-ibtn" data-k="remove" aria-label="Remove this zone">Remove</button></td>`;

  const fillRows = (t: Track) => {
    const inst = sampler(t);
    const zones = inst?.zones ?? [];
    const doc = engine.get("document");
    // the options: the session's media and every sample the zones play, by its own name
    const options = new Map<string, string>(Object.values(doc.media).map((m) => [m.id, m.name]));
    zones.forEach((x, i) => {
      if (!options.has(x.media)) options.set(x.media, x.name ?? `Sample ${i + 1}`);
    });
    const shape = `${t.id}|${zones.length}|${[...options.keys()].join(",")}`;
    if (shape !== shown) {
      shown = shape;
      rows.replaceChildren(
        ...zones.map((_, i) => {
          const tr = document.createElement("tr");
          tr.dataset.i = String(i);
          tr.innerHTML = rowHtml;
          const sel = tr.querySelector<HTMLSelectElement>('[data-k="media"]');
          for (const [id, name] of options) {
            const o = document.createElement("option");
            o.value = id;
            o.textContent = name;
            sel?.append(o);
          }
          return tr;
        }),
      );
    }
    zones.forEach((x, i) => {
      const tr = rows.children[i] as HTMLElement | undefined;
      if (!tr) return;
      const values: Record<string, string> = { media: x.media, root: String(x.root), lo: String(x.lo), hi: String(x.hi), velLo: String(x.velLo), velHi: String(x.velHi), tune: String(x.tune ?? 0), gainDb: String(x.gainDb ?? 0), loopMode: String(x.loopMode ?? 0), loopStart: String(x.loopStart ?? 0), loopEnd: String(x.loopEnd ?? 0) };
      for (const el of tr.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]")) {
        const k = el.dataset.k ?? "";
        if (k in values && document.activeElement !== el && el.value !== values[k]) el.value = values[k];
        if (k === "root" || k === "lo" || k === "hi") el.title = noteName(Number(values[k]));
      }
    });
    const attack = z<HTMLInputElement>("attack");
    const release = z<HTMLInputElement>("release");
    if (document.activeElement !== attack) attack.value = String(inst?.attack ?? 0.002);
    if (document.activeElement !== release) release.value = String(inst?.release ?? 0.3);
  };

  const fromRows = (): SamplerZone[] =>
    [...rows.children].map((tr) => {
      const v = (k: string) => (tr.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${k}"]`)?.value ?? "");
      const t = track();
      const before = sampler(t)?.zones?.[Number((tr as HTMLElement).dataset.i)];
      const mode = Number(v("loopMode"));
      return { media: v("media"), root: Number(v("root")), lo: Number(v("lo")), hi: Number(v("hi")), velLo: Number(v("velLo")), velHi: Number(v("velHi")), tune: Number(v("tune")), gainDb: Number(v("gainDb")), loopMode: mode === 1 || mode === 3 ? mode : 0, loopStart: Number(v("loopStart")), loopEnd: Number(v("loopEnd")), ...(before?.media === v("media") && before.name ? { name: before.name } : {}) };
    });

  dialog.addEventListener("change", (e) => {
    const t = track();
    const el = e.target as HTMLElement;
    if (!t || !sampler(t)) return;
    if (el.dataset.z === "attack" || el.dataset.z === "release") {
      apply(t.id, { zones: sampler(t)?.zones ?? [], attack: Number(z<HTMLInputElement>("attack").value), release: Number(z<HTMLInputElement>("release").value) }, true);
      return;
    }
    if (el.closest("[data-k]")) apply(t.id, { zones: cleanZones(fromRows()) }, true);
  });
  dialog.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-k='remove'], [data-z='add'], [data-z='clear']");
    const t = track();
    const inst = sampler(t);
    if (!el || !t || !inst) return;
    const zones = inst.zones ?? [];
    if (el.dataset.k === "remove") {
      const i = Number(el.closest<HTMLElement>("tr")?.dataset.i);
      apply(t.id, { zones: zones.filter((_, k) => k !== i) }, true);
    } else if (el.dataset.z === "add") {
      const last = zones[zones.length - 1];
      const media = last?.media ?? inst.media ?? Object.keys(engine.get("document").media)[0];
      if (!media) {
        setText(notice, "Import a sample first");
        return;
      }
      apply(t.id, { zones: [...zones, last ? { ...last } : { media, root: inst.root ?? 60, lo: 0, hi: 127, velLo: 1, velHi: 127 }] }, true);
    } else {
      apply(t.id, { zones: [] });
      dialog.close();
    }
  });
  zonesButton?.addEventListener("click", () => {
    const t = track();
    if (!t) return;
    if (!sampler(t)?.zones?.length) {
      // a single sample becomes the first zone, so the table has a row to start from
      const inst = sampler(t);
      if (!inst?.media) {
        setText(notice, "Choose a sample, or load a SoundFont, first");
        return;
      }
      apply(t.id, { zones: [{ media: inst.media, root: inst.root, lo: 0, hi: 127, velLo: 1, velHi: 127 }] });
    }
    fillRows(engine.get("document").tracks.find((x) => x.id === t.id) ?? t);
    if (!dialog.open) dialog.showModal();
  });

  return {
    sync(t: Track) {
      const inst = sampler(t);
      const zoned = !!inst?.zones?.length;
      for (const el of body.querySelectorAll<HTMLElement>("[data-single-only]")) if (el.hidden !== (!inst || zoned)) el.hidden = !inst || zoned;
      for (const el of body.querySelectorAll<HTMLElement>("[data-zones-only]")) if (el.hidden !== !zoned) el.hidden = !zoned;
      const sf = soundfonts.get(t.id);
      const presetsOn = zoned && !!sf && sf.presets.length > 1;
      for (const el of body.querySelectorAll<HTMLElement>("[data-preset-only]")) if (el.hidden !== !presetsOn) el.hidden = !presetsOn;
      if (presetsOn && sf && presetSel) {
        const sig = sf.presets.map((p) => p.index).join(",");
        if (presetSel.dataset.sig !== sig) {
          presetSel.dataset.sig = sig;
          presetSel.replaceChildren(
            ...sf.presets.map((p) => {
              const o = document.createElement("option");
              o.value = String(p.index);
              o.textContent = `${p.bank}:${p.program} ${p.name}`;
              return o;
            }),
          );
        }
        if (document.activeElement !== presetSel && presetSel.value !== String(sf.preset)) presetSel.value = String(sf.preset);
      }
      if (zoned && inst?.zones) {
        setText(note?.querySelector<HTMLElement>("[data-zones-count]") ?? null, `${inst.zones.length} zone${inst.zones.length === 1 ? "" : "s"}`);
        setText(note?.querySelector<HTMLElement>("[data-zones-name]") ?? null, inst.name ? ` · ${inst.name}` : "");
      }
      if (dialog.open && inst) fillRows(t);
    },
  };
}
