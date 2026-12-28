import type { Engine, SessionDoc } from "../engine";
import type { Player } from "../audio/player";
import { FileChanged, listProjects, openDemo, openFile, openProject, RevisionConflict, saveFile, saveProject, type OpenedProject, type ProjectSummary, type SessionFile } from "../io/projects-client";
import { templateOf } from "../engine/template";
import { emptyDocument } from "../engine/document";
import { delayedIndicator, patchList, setText } from "../vendor/nodemode/dom-stable";
import { dropWork } from "./autosave-slot";
import { t } from "./i18n";
import { currentView } from "./lanes";
import { takeHeld } from "./record";
import { KEPT_SESSION, mayReplace } from "./replace-guard";

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function when(savedAt: string | null): string {
  if (!savedAt) return "unknown date";
  const date = new Date(savedAt);
  return Number.isNaN(date.getTime()) ? savedAt : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The saved session's name while nothing has changed since it was saved (so the cloud saves it as it is), else null. */
let savedSession: () => string | null = () => null;
export const savedSessionName = (): string | null => savedSession();

/** The .fmw outside the saved sessions that Save writes, for a session opened from one, else null; and the one the name
 *  savedSessionName gives stands for. */
let openedFile: () => SessionFile | null = () => null;
export const sessionFile = (): SessionFile | null => openedFile();
let savedFile: () => string | null = () => null;
export const savedSessionPath = (): string | null => savedFile();

/** issue #48: whether the window may close now; with unsaved changes it asks first (save, close without saving, or
 *  stay), so the window's Close never drops work unasked. `asks` runs just before the question. */
let guardClose: (asks: () => void) => Promise<boolean> = async () => true;
export const confirmClose = (asks: () => void): Promise<boolean> => guardClose(asks);

/** A .fmw the desktop app was asked to open while this page runs, by its path; unsaved changes are asked about first. */
let giveFile: (path: string) => void = () => undefined;
export const openGivenFile = (path: string): void => giveFile(path);

export function mountProjects(host: HTMLElement, engine: Engine, player: Player): void {
  const nameField = host.querySelector<HTMLInputElement>("input.fw-session-name");
  const saveButton = host.querySelector<HTMLButtonElement>('[data-action="save"]');
  const openButton = host.querySelector<HTMLButtonElement>('[data-action="open"]');
  const notice = host.querySelector<HTMLElement>(".fw-notice");

  const popover = document.createElement("div");
  popover.className = "fw-popover";
  popover.hidden = true;
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "Open a saved session");
  popover.innerHTML = `<div class="fw-popover-title">Saved sessions</div><div class="fw-popover-list"></div><div class="fw-popover-empty" hidden>No saved sessions yet</div><button type="button" class="fw-ibtn fw-popover-file" data-open-file>Open a .fmw file…</button><input type="file" accept=".fmw" hidden data-open-input>`;
  document.getElementById("overlay-root")?.append(popover);
  const list = popover.querySelector(".fw-popover-list") as HTMLElement;
  const empty = popover.querySelector(".fw-popover-empty") as HTMLElement;
  // A session on disk (the browser cannot hand the engine a path): picked here, sent through ui/import.ts's .fmw path
  const fileInput = popover.querySelector<HTMLInputElement>("[data-open-input]") as HTMLInputElement;
  popover.querySelector("[data-open-file]")?.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    if (fileInput.files?.length) host.dispatchEvent(new CustomEvent("fw-import-files", { detail: fileInput.files }));
    fileInput.value = "";
    close();
  });

  let lastSaved: SessionDoc = engine.get("document");
  let known: { name: string; revision: number; file?: SessionFile } | null = null;
  let busy = false;
  let waiting: (() => void) | null = null; // a session asked for while a save or another open runs
  const sessionName = () => nameField?.value.trim() || "Untitled session";
  // the .fmw Save writes: the one the session was opened from, until the session is given another name
  const ownFile = () => (known && known.name === sessionName() ? known.file ?? null : null);
  openedFile = ownFile;
  const unsaved = () => {
    const doc = engine.get("document");
    return doc !== lastSaved && doc.tracks.length > 0;
  };

  const withNotice = async (pending: string, work: () => Promise<string>) => {
    if (busy) return;
    busy = true;
    let shown = false;
    let final = "";
    const dismiss = delayedIndicator(
      () => {
        shown = true;
        setText(notice, pending);
      },
      () => setText(notice, final),
    );
    try {
      final = await work();
    } catch (err) {
      final = reason(err);
    } finally {
      dismiss();
      if (!shown) setText(notice, final);
      busy = false;
    }
    const next = waiting;
    waiting = null;
    next?.();
  };

  const save = () =>
    withNotice(`Saving ${sessionName()}`, async () => {
      const name = sessionName();
      const doc = engine.get("document");
      let base = known && known.name === name ? known.revision : 0;
      let file = ownFile();
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // AU-34: the view goes with what is sent, not into the engine's document (so it is not an unsaved change)
          const sent = { ...doc, view: currentView(engine) };
          if (file) {
            const saved = await saveFile(file, sent);
            known = { name, revision: saved.revision, file: { path: file.path, stamp: saved.stamp } };
          } else known = { name, revision: (await saveProject(name, sent, base)).revision };
          lastSaved = doc;
          savedAt = new Date();
          writeState();
          host.dispatchEvent(new CustomEvent("fw-saved", { detail: { name, doc } }));
          return `Saved ${name}`;
        } catch (err) {
          if (file && err instanceof FileChanged && attempt === 0) {
            if (!window.confirm(t("The file has changed since formwav opened it. Replace it with this session? What it holds now will be lost."))) return "Not saved: the file was kept as it is";
            file = { path: file.path, stamp: err.stamp };
            continue;
          }
          if (!(err instanceof RevisionConflict) || attempt > 0) return `Could not save: ${reason(err)}`;
          const question =
            base === 0
              ? `A saved session named "${name}" already exists. Replace it with this one?`
              : `"${name}" was saved from another window after this one opened it. Replace that version with this one?`;
          if (!window.confirm(question)) return `Not saved: "${name}" was kept as it is`;
          base = err.revision;
        }
      }
      return `Could not save ${name}`;
    });

  const close = () => {
    if (popover.hidden) return;
    popover.hidden = true;
    openButton?.setAttribute("aria-expanded", "false");
  };

  const updateRow = (row: HTMLElement, p: ProjectSummary) => {
    row.dataset.name = p.name;
    setText(row.querySelector(".fw-popover-name"), p.name);
    setText(row.querySelector(".fw-popover-meta"), `${p.tracks} ${p.tracks === 1 ? "track" : "tracks"} · ${when(p.savedAt)}`);
    const thumb = row.querySelector<HTMLImageElement>(".fw-session-thumb");
    if (thumb) {
      const src = p.thumbnail ? `/api/projects/${encodeURIComponent(p.name)}/thumbnail.png?r=${p.revision}` : "";
      if (src && thumb.getAttribute("src") !== src) thumb.setAttribute("src", src);
      if (thumb.hidden === !!p.thumbnail) thumb.hidden = !p.thumbnail;
    }
  };

  const show = async () => {
    if (!openButton || !popover.hidden) return;
    let items: ProjectSummary[];
    try {
      items = await listProjects();
    } catch (err) {
      setText(notice, `Could not list sessions: ${reason(err)}`);
      return;
    }
    patchList(list, items, {
      key: (p) => p.name,
      create: (p) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "fw-popover-row";
        row.innerHTML = `<img class="fw-session-thumb" alt="" width="160" height="32" hidden><span class="fw-popover-name"></span><span class="fw-popover-meta"></span>`;
        updateRow(row, p);
        return row;
      },
      update: updateRow,
    });
    const none = items.length === 0;
    if (empty.hidden === none) empty.hidden = !none;
    // Open lives in the File menu, which has closed by the time the list loads; anchor to whatever is on screen.
    const own = openButton.getBoundingClientRect();
    const r = own.width > 0 ? own : (openButton.closest(".fw-menu")?.querySelector(".fw-menu-btn")?.getBoundingClientRect() ?? own);
    popover.style.top = `${Math.round(r.bottom + 4)}px`;
    popover.style.left = `${Math.round(r.left)}px`;
    popover.hidden = false;
    openButton.setAttribute("aria-expanded", "true");
    list.querySelector<HTMLButtonElement>(".fw-popover-row")?.focus();
  };

  const takeIn = (opened: OpenedProject, copied: boolean): string => {
    player.stop();
    if (opened.document.template) {
      // S13: a template starts a new session; saving it never writes over the template
      const { template: _t, ...fresh } = opened.document;
      engine.loadDocument(fresh);
      lastSaved = engine.get("document");
      known = null;
      savedAt = null;
      writeState();
      if (nameField && nameField.value !== "Untitled") nameField.value = "Untitled";
      return `Started a new session from the template ${opened.name}`;
    }
    const name = opened.name.trim();
    engine.loadDocument(opened.document);
    lastSaved = engine.get("document");
    host.dispatchEvent(new CustomEvent("fw-opened", { detail: name }));
    known = { name, revision: opened.revision, ...(opened.file ? { file: { path: opened.file, stamp: opened.stamp ?? "" } } : {}) };
    savedAt = null;
    writeState();
    if (nameField && nameField.value !== name) nameField.value = name;
    // PLAN_v13 S15: a picture found neither in the store nor near the session is named
    if (opened.missing?.length) return `Opened ${name}; the picture ${opened.missing[0]} was not found (put it beside the session and open it again)`;
    if (opened.later) return `Opened ${name}; Saved sessions has a later version of it, from when Save wrote a copy`;
    return copied ? `Opened a copy of ${name}: Save writes the copy, not the file it came from` : `Opened ${name}`;
  };
  const open = (name: string, copied = false) => {
    close();
    if (busy) {
      waiting = () => open(name, copied);
      return;
    }
    if (unsaved() && !window.confirm(`Open "${name}"? Unsaved changes to the current session will be lost.`)) return;
    const before = engine.get("document");
    void withNotice(`Opening ${name}`, async () => {
      let opened;
      try {
        opened = await openProject(name);
      } catch (err) {
        return `Could not open ${name}: ${reason(err)}`;
      }
      return mayReplace(engine, before) ? takeIn(opened, copied) : KEPT_SESSION;
    });
  };
  // Home (ui/home.ts), the cloud (ui/cloud.ts) and a dropped .fmw (ui/import.ts, a copy: the page gets no path) open a
  // session through the same path, unsaved-changes guard included
  host.addEventListener("fw-open-project", (e) => {
    const asked = (e as CustomEvent<string | { copy: string }>).detail;
    if (!asked) return;
    if (typeof asked === "string") open(asked);
    else open(asked.copy, true);
  });
  // PLAN_v13 S12: File > Open the demo session, a new unsaved session the engine makes in code
  host.querySelector('[data-action="demo"]')?.addEventListener("click", () => {
    if (unsaved() && !window.confirm("Open the demo session? Unsaved changes to the current session will be lost.")) return;
    const before = engine.get("document");
    void withNotice("Making the demo session", async () => {
      let made;
      try {
        made = await openDemo(before.tracks.length ? before.sampleRate : 48000);
      } catch (err) {
        return `Could not make the demo session: ${reason(err)}`;
      }
      if (!mayReplace(engine, before)) return KEPT_SESSION;
      player.stop();
      engine.loadDocument(made.document);
      lastSaved = engine.get("document");
      known = null;
      savedAt = null;
      writeState();
      if (nameField && nameField.value !== made.name) nameField.value = made.name;
      return "Opened the demo session: 16 bars at 104 BPM; save it to keep it";
    });
  });
  // Home > Demos and Templates (ui/start-content.ts): a new unsaved session the page builds, through the same guard,
  // so Save asks for a name and never writes over the demo or the session open before
  host.addEventListener("fw-load-session", (e) => {
    const job = (e as CustomEvent<{ name: string; build: () => Promise<SessionDoc>; then?: () => void; pending: string; done: string; failed: string }>).detail;
    if (unsaved() && !window.confirm("Start a new session? Unsaved changes to the current session will be lost.")) return;
    const before = engine.get("document");
    void withNotice(job.pending, async () => {
      let doc: SessionDoc;
      try {
        doc = await job.build();
      } catch (err) {
        return `${job.failed}: ${reason(err)}`;
      }
      if (!mayReplace(engine, before)) return KEPT_SESSION;
      player.stop();
      engine.loadDocument(doc);
      job.then?.();
      lastSaved = engine.get("document");
      known = null;
      savedAt = null;
      writeState();
      if (nameField && nameField.value !== job.name) nameField.value = job.name;
      return job.done;
    });
  });
  const startNew = () => {
    if (unsaved() && !window.confirm("Start a new session? Unsaved changes to the current session will be lost.")) return;
    player.stop();
    engine.loadDocument(emptyDocument(engine.get("document").sampleRate));
    lastSaved = engine.get("document");
    known = null;
    savedAt = null;
    writeState();
    if (nameField && nameField.value !== "Untitled session") nameField.value = "Untitled session";
    setText(notice, "Started a new empty session");
  };
  host.querySelector('[data-action="new"]')?.addEventListener("click", startNew);
  savedSession = () => (known && !unsaved() ? known.name : null);
  savedFile = () => (known && !unsaved() ? known.file?.path ?? null : null);
  guardClose = async (asks) => {
    if (takeHeld() || unsaved()) asks();
    if (takeHeld()) {
      const leave = await new Promise<Record<string, unknown> | null>((done) =>
        host.dispatchEvent(new CustomEvent("fw-ask", { detail: { title: "Close while recording?", note: "The take so far is not saved. Cancel keeps recording.", fields: [], ok: "Close", done } })),
      );
      if (!leave) return false;
    }
    if (!unsaved()) return true;
    const answer = await new Promise<Record<string, unknown> | null>((done) =>
      host.dispatchEvent(
        new CustomEvent("fw-ask", {
          detail: {
            title: "Close formwav",
            note: "This session has changes that are not saved. Cancel keeps the window open.",
            fields: [{ key: "what", label: "Changes", value: "save", options: [["save", "Save them, then close"], ["discard", "Close without saving"]] }],
            ok: "Close",
            done,
          },
        }),
      ),
    );
    if (!answer) return false;
    if (answer.what === "save") {
      await save();
      return !unsaved();
    }
    await dropWork().catch(() => undefined);
    return true;
  };
  const docState = host.querySelector<HTMLElement>(".fw-doc-state");
  let savedAt: Date | null = null;
  const writeState = () => {
    const doc = engine.get("document");
    const time = savedAt ? savedAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
    setText(docState, unsaved() ? (known ? "Unsaved changes" : "Not saved yet") : known ? (time ? `Saved at ${time}` : "No changes since opening") : doc.tracks.length ? "Not saved yet" : "Nothing to save yet");
    writeTitle();
  };
  // the window's title as the family writes it: the session's name, a dot while it has unsaved changes, then the app
  const writeTitle = () => {
    const name = nameField?.value.trim() || "Untitled session";
    const next = `${unsaved() && engine.get("document").tracks.length ? "• " : ""}${name} - FormWav`;
    if (document.title !== next) document.title = next;
  };
  nameField?.addEventListener("input", writeTitle);
  engine.subscribe("document", writeState);
  writeState();
  // recovered work (ui/autosave.ts) is a session not saved yet: Save asks before it replaces one of the same name
  // (or the .fmw it was opened from, when that has changed since)
  host.addEventListener("fw-recovered", (e) => {
    const { name, file } = (e as CustomEvent<{ name: string; file?: SessionFile | null }>).detail;
    known = file ? { name, revision: 0, file } : null;
    savedAt = null;
    writeState();
  });

  // The home screen of recent projects: the empty timeline lists the latest saved sessions.
  const emptyStage = host.querySelector<HTMLElement>(".fw-empty");
  const recent = document.createElement("div");
  recent.className = "fw-recent";
  recent.hidden = true;
  emptyStage?.append(recent);
  const showRecent = async () => {
    let items: ProjectSummary[] = [];
    try {
      items = await listProjects();
    } catch {
      items = [];
    }
    const top = [...items].sort((a, b) => (b.savedAt ?? "").localeCompare(a.savedAt ?? "")).slice(0, 6);
    const heading = document.createElement("h2");
    heading.className = "fw-recent-title";
    heading.textContent = "Recent sessions";
    recent.replaceChildren(
      ...(top.length ? [heading] : []),
      ...top.map((p) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "fw-recent-row";
        row.dataset.name = p.name;
        const title = document.createElement("span");
        title.className = "fw-recent-name";
        title.textContent = p.name;
        const meta = document.createElement("span");
        meta.className = "fw-recent-meta";
        meta.textContent = `${p.tracks} track${p.tracks === 1 ? "" : "s"}${p.savedAt ? ` · ${new Date(p.savedAt).toLocaleDateString()}` : ""}`;
        if (p.thumbnail) {
          const thumb = document.createElement("img");
          thumb.className = "fw-session-thumb";
          thumb.alt = "";
          thumb.width = 160;
          thumb.height = 32;
          thumb.src = `/api/projects/${encodeURIComponent(p.name)}/thumbnail.png?r=${p.revision}`;
          row.append(thumb);
        }
        row.append(title, meta);
        return row;
      }),
    );
    if (recent.hidden === top.length > 0) recent.hidden = top.length === 0;
  };
  recent.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".fw-recent-row");
    if (row?.dataset.name) open(row.dataset.name);
  });
  let wasEmpty = true;
  engine.subscribe("document", (doc) => {
    const isEmpty = doc.tracks.length === 0;
    if (isEmpty && !wasEmpty) void showRecent();
    wasEmpty = isEmpty;
  });
  void showRecent();

  saveButton?.addEventListener("click", () => void save());
  // S13: Save as template (asked for a name through the editing dialog) and Revert to saved (Open's own guard asks
  // before the changes go)
  host.querySelector('[data-action="save-template"]')?.addEventListener("click", () => {
    const doc = engine.get("document");
    if (!doc.tracks.length) return setText(notice, "Add a track first: a template keeps the tracks, buses and effects");
    const asked = new Promise<Record<string, unknown> | null>((done) =>
      host.dispatchEvent(new CustomEvent("fw-ask", { detail: { title: "Save as template", note: "The tracks, buses, routing, effects, automation, tempo and markers, without the audio. Open it to start a new session from it.", fields: [{ key: "name", label: "Name", value: `${sessionName()} template`, text: true }], ok: "Save", done } })),
    );
    void asked.then((v) => {
      const name = typeof v?.name === "string" ? v.name.trim() : "";
      if (!name) return;
      void withNotice(`Saving the template ${name}`, async () => {
        try {
          await saveProject(name, templateOf(doc), 0);
        } catch (err) {
          if (!(err instanceof RevisionConflict) || !window.confirm(`A saved session named "${name}" already exists. Replace it with this template?`)) return `Could not save the template: ${reason(err)}`;
          await saveProject(name, templateOf(doc), err.revision);
        }
        return `Saved the template ${name}: open it to start a new session from it`;
      });
    });
  });
  host.querySelector('[data-action="revert"]')?.addEventListener("click", () => {
    if (!known) return setText(notice, "Nothing to revert to: this session has not been saved");
    if (!unsaved()) return setText(notice, `No changes since ${known.name} was saved`);
    if (known.file) giveFile(known.file.path);
    else open(known.name);
  });
  openButton?.setAttribute("aria-expanded", "false");
  openButton?.addEventListener("click", () => (popover.hidden ? void show() : close()));
  list.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".fw-popover-row");
    if (row?.dataset.name) open(row.dataset.name);
  });
  nameField?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void save();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    const target = e.target as Node;
    if (!popover.hidden && !popover.contains(target) && !openButton?.contains(target)) close();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "s") {
      e.preventDefault();
      void save();
    } else if (key === "o") {
      e.preventDefault();
      void show();
    } else if (key === "n" && !e.shiftKey) {
      e.preventDefault();
      startNew();
    }
  });

  // The desktop app hands over a .fmw the user opened with it (src-tauri main.rs): as ?open=<path> when it starts, the
  // address cleaned first so a reload does not open it again, and as an event while this page runs (ui/desktop.ts).
  giveFile = (path) => {
    if (busy) {
      waiting = () => giveFile(path);
      return;
    }
    if (takeHeld()) return setText(notice, "A take is being recorded: stop it, then open the file again");
    const file = path.split(/[\\/]/).pop();
    if (unsaved() && !window.confirm(`Open "${file}"? Unsaved changes to the current session will be lost.`)) return;
    const before = engine.get("document");
    void withNotice(`Opening ${file}`, async () => {
      let opened;
      try {
        opened = await openFile(path);
      } catch (err) {
        return `Could not open ${path}: ${reason(err)}`;
      }
      return mayReplace(engine, before) ? takeIn(opened, false) : KEPT_SESSION;
    });
  };
  const handed = new URLSearchParams(location.search).get("open");
  if (handed) {
    history.replaceState(null, "", location.pathname);
    giveFile(handed);
  }
  // Refresh, Back and any other way of leaving the page; the window's Close asks through guardClose
  window.addEventListener("beforeunload", (e) => {
    if (unsaved()) e.preventDefault();
  });
}
