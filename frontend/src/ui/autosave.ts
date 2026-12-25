import type { Engine } from "../engine";
import type { SessionDoc } from "../engine/document";
import type { SessionFile } from "../io/projects-client";
import { setText } from "../vendor/nodemode/dom-stable";
import { dropWork, keepWork } from "./autosave-slot";
import { sessionFile } from "./projects";
import { KEPT_SESSION, mayReplace } from "./replace-guard";

/**
 * PLAN_v14 W4: work that a crash, a closed window or a lost power cut cannot take. Every 30 s, while the session has
 * changes not saved, the window hands the engine its latest state (/api/autosave, a file of its own for each start of
 * the page: ui/autosave-slot.ts); a save clears it. On the next start every autosave with clips in it is offered back
 * through the editing dialog, newest first: Recover it, Discard it, or Cancel to be asked again next time.
 */
type Field = { key: string; label: string; value: string; options: [string, string][] };
type Kept = { run: string; name?: string; savedAt?: number; tracks?: number; clips?: number };

export function mountAutosave(host: HTMLElement, engine: Engine): void {
  const nameField = host.querySelector<HTMLInputElement>("input.fw-session-name");
  const notice = host.querySelector<HTMLElement>(".fw-notice");
  let last: SessionDoc = engine.get("document");
  let saved: SessionDoc = last;
  let busy = false;
  const keep = (doc: SessionDoc) =>
    keepWork({ name: nameField?.value.trim() || "Untitled session", file: sessionFile(), document: doc }).then((ok) => {
      if (ok) last = doc;
      return ok;
    });

  host.addEventListener("fw-saved", (e) => {
    saved = (e as CustomEvent<{ doc: SessionDoc }>).detail.doc;
    if (engine.get("document") !== saved) return;
    last = saved;
    void dropWork().catch(() => undefined);
  });
  host.addEventListener("fw-opened", () => {
    saved = engine.get("document");
    last = saved;
    void dropWork().catch(() => undefined);
  });
  window.setInterval(() => {
    const doc = engine.get("document");
    if (busy || doc === last || doc === saved || !doc.tracks.length) return;
    busy = true;
    void keep(doc)
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
  }, 30000);

  const ask = (title: string, note: string, fields: Field[], ok: string) =>
    new Promise<Record<string, unknown> | null>((done) => host.dispatchEvent(new CustomEvent("fw-ask", { detail: { title, note, fields, ok, done } })));
  const revealed = () =>
    new Promise<void>((done) => {
      if (document.body.classList.contains("app-ready")) return done();
      const watch = new MutationObserver(() => {
        if (!document.body.classList.contains("app-ready")) return;
        watch.disconnect();
        done();
      });
      watch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    });
  void (async () => {
    try {
      const found = (await (await fetch("/api/autosave")).json()) as { kept?: Kept[] };
      const offers = (found.kept ?? []).filter((k) => k.clips);
      if (!offers.length) return;
      await revealed();
      await document.fonts.ready;
      for (const kept of offers) {
        const when = new Date((kept.savedAt ?? 0) * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
        const answer = await ask(
          "Recover unsaved work",
          `formwav closed with unsaved changes to "${kept.name}" (${kept.tracks} track${kept.tracks === 1 ? "" : "s"}, ${kept.clips} clip${kept.clips === 1 ? "" : "s"}), kept at ${when}. Cancel asks again next time.`,
          [{ key: kept.run, label: "This work", value: "recover", options: [["recover", "Recover it"], ["discard", "Discard it"]] }],
          "Continue",
        );
        if (!answer) {
          if (host.querySelector("dialog.fw-ask-dialog[open]")) return;
          continue;
        }
        if (answer[kept.run] === "discard") {
          await dropWork(kept.run);
          setText(notice, "Discarded the unsaved work");
          continue;
        }
        const full = (await (await fetch(`/api/autosave?run=${kept.run}&full=1`)).json()) as { name?: string; file?: SessionFile | null; document?: SessionDoc };
        if (!full.document) return;
        if (!mayReplace(engine, saved)) {
          setText(notice, KEPT_SESSION);
          return;
        }
        engine.loadDocument(full.document);
        host.dispatchEvent(new CustomEvent("fw-recovered", { detail: { name: full.name ?? "", file: full.file } }));
        if (nameField && full.name && nameField.value !== full.name) {
          nameField.value = full.name;
          nameField.dispatchEvent(new Event("input", { bubbles: true }));
        }
        setText(notice, `Recovered ${full.name ?? "the unsaved session"}: save it to keep it`);
        if (await keep(engine.get("document"))) await dropWork(kept.run);
        return;
      }
    } catch {
      // nothing kept, or the engine not reachable yet: nothing to offer
    }
  })();
}
