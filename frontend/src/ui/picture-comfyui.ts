import type { Engine } from "../engine";
import type { Picture } from "../engine/document";
import { setText } from "../vendor/nodemode/dom-stable";

type Flow = { id: string; title?: string; description?: string; ready: boolean; missing: string[]; fits: boolean; prompt: string | null };
type Run = { id: string; state: string; progress: number; error?: string; result?: { picture?: Omit<Picture, "start">; caption?: string; cached?: boolean } };

const FINAL = new Set(["done", "failed", "cancelled"]);

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(path, { method, headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = (await res.json().catch(() => ({}))) as T & { detail?: unknown };
  if (!res.ok) throw new Error(typeof out.detail === "string" ? out.detail : `the engine answered ${res.status}`);
  return out;
}

/**
 * The picture panel's ComfyUI row: a FormBridge workflow run on the session's picture in the person's own ComfyUI.
 * A moving result becomes the session's picture (one undoable set-picture, at the same start); a caption shows as text.
 */
export function mountPictureComfy(panel: HTMLElement, engine: Engine): void {
  const box = document.createElement("div");
  box.className = "fw-picture-comfy";
  box.innerHTML = `<div class="fw-picture-bar"><label class="fw-q-field"><span translate="no">ComfyUI</span> <input type="url" size="22" spellcheck="false" autocomplete="off" data-cf-base aria-label="ComfyUI address" translate="no"></label><button type="button" class="fw-ibtn" data-cf-check>Check</button></div><div class="fw-picture-bar"><select data-cf-flow aria-label="ComfyUI workflow"></select><button type="button" class="fw-ibtn" data-cf-run disabled title="Run a FormBridge workflow on this picture in your own ComfyUI">Run in ComfyUI</button><button type="button" class="fw-ibtn" data-cf-cancel hidden>Cancel</button></div><label class="fw-q-field" data-cf-prompt-row hidden>Prompt <input type="text" data-cf-prompt></label><p class="fw-picture-comfy-note" data-cf-note></p><textarea class="fw-picture-comfy-caption" rows="3" readonly data-cf-caption hidden></textarea>`;
  panel.append(box);
  const q = <T extends HTMLElement>(name: string) => box.querySelector<T>(`[data-cf-${name}]`)!;
  const base = q<HTMLInputElement>("base"), select = q<HTMLSelectElement>("flow"), runButton = q<HTMLButtonElement>("run");
  const cancelButton = q<HTMLButtonElement>("cancel"), note = q<HTMLElement>("note"), caption = q<HTMLTextAreaElement>("caption");
  const promptRow = q<HTMLElement>("prompt-row"), prompt = q<HTMLInputElement>("prompt");
  const flows = new Map<string, Flow>();
  let running = "";
  let loaded = false;

  const say = (text: string) => setText(note, text);
  const chosen = () => flows.get(select.value);
  const refresh = () => {
    const flow = chosen();
    const pic = engine.get("document").picture;
    runButton.disabled = !!running || !flow || !flow.ready || !pic;
    if (promptRow.hidden === !!flow?.prompt) promptRow.hidden = !flow?.prompt;
    if (!running) say(!flow ? "" : !pic ? "Open a video first." : flow.ready ? (flow.description ?? "") : `Not ready. Missing: ${flow.missing.join("; ")}`);
  };

  const options = (listed: Flow[]) => {
    const wanted = new Set(listed.map((f) => f.id));
    for (const option of [...select.options]) if (!wanted.has(option.value)) option.remove();
    for (const flow of listed) {
      let option = [...select.options].find((o) => o.value === flow.id);
      if (!option) {
        option = document.createElement("option");
        option.value = flow.id;
        select.append(option);
      }
      const label = `${flow.title ?? flow.id}${flow.ready ? "" : " (not ready)"}`;
      if (option.textContent !== label) option.textContent = label;
    }
  };

  const check = async () => {
    const saved = await call<{ base: string }>("/api/formbridge", "PUT", { base: base.value.trim() });
    if (document.activeElement !== base) base.value = saved.base;
    const found = await call<{ ok: boolean; message?: string; comfyui?: { version?: string }; pack?: { version?: string } }>("/api/formbridge/handshake");
    if (!found.ok) {
      say(found.message ?? "");
      return;
    }
    const listed = (await call<{ workflows: Flow[] }>("/api/formbridge/workflows")).workflows.filter((f) => f.fits);
    flows.clear();
    for (const flow of listed) flows.set(flow.id, flow);
    options(listed);
    loaded = true;
    refresh();
  };

  const follow = async (id: string) => {
    for (;;) {
      const run = await call<Run>(`/api/formbridge/runs/${id}`);
      if (FINAL.has(run.state)) return run;
      say(`Working in ComfyUI: ${Math.round((run.progress || 0) * 100)}%`);
      await new Promise((resolve) => window.setTimeout(resolve, 700));
    }
  };

  const start = async () => {
    const flow = chosen();
    const doc = engine.get("document");
    const pic = doc.picture;
    if (!flow || !pic || running) return;
    const at = Math.max(0, (engine.get("transport").positionSamples - pic.start) / doc.sampleRate);
    const slots = flow.prompt && prompt.value.trim() ? { [flow.prompt]: prompt.value.trim() } : {};
    const begun = await call<Run>("/api/formbridge/runs", "POST", { workflow: flow.id, picture: pic.id, at, slots });
    running = begun.id;
    cancelButton.hidden = false;
    refresh();
    try {
      const run = await follow(begun.id);
      if (run.state === "cancelled") return say("Cancelled.");
      if (run.state === "failed") return say(run.error ?? "The ComfyUI run failed.");
      const made = run.result?.picture;
      const current = engine.get("document").picture;
      if (made && current) {
        const placed: Picture = { ...made, start: current.start, burnIn: current.burnIn };
        engine.dispatch({ type: "batch", commands: [{ type: "set-picture", picture: placed }], label: `Replaced the picture with ${made.name}` });
      }
      if (run.result?.caption) {
        if (caption.value !== run.result.caption) caption.value = run.result.caption;
        caption.hidden = false;
      }
      say(made ? `Replaced the picture with ${made.name}` : "Caption ready.");
    } finally {
      running = "";
      cancelButton.hidden = true;
      refresh();
    }
  };

  q("check").addEventListener("click", () => void check().catch((err) => say(err instanceof Error ? err.message : String(err))));
  select.addEventListener("change", refresh);
  runButton.addEventListener("click", () => void start().catch((err) => say(err instanceof Error ? err.message : String(err))));
  cancelButton.addEventListener("click", () => {
    if (running) void call(`/api/formbridge/runs/${running}/cancel`, "POST").catch(() => undefined);
  });
  engine.subscribe("document", refresh);
  void call<{ base: string }>("/api/formbridge").then((saved) => {
    if (document.activeElement !== base) base.value = saved.base;
  }).catch(() => undefined);
  new IntersectionObserver((seen) => {
    if (!loaded && seen.some((e) => e.isIntersecting)) void check().catch((err) => say(err instanceof Error ? err.message : String(err)));
  }).observe(box);
}
