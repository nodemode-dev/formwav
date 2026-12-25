// The desktop app's window chrome (src-tauri): the overlay title bar on macOS, caption buttons and a draggable title bar
// on Windows and Linux, the window title, and the native macOS menu's events. Everything here is a no-op in a plain
// browser: it speaks to Tauri only through window.__TAURI_INTERNALS__, so there is no @tauri-apps/api dependency.

import { mountMenu } from "./file-menu";
import { t } from "./i18n";
import { confirmClose, openGivenFile } from "./projects";
import { toast } from "./toast";

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

interface Internals {
  invoke: Invoke;
  transformCallback: (callback: (event: { payload: unknown }) => void, once?: boolean) => number;
  metadata?: { currentWindow?: { label?: string } };
}

function internals(): Internals | null {
  const found = (window as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__;
  return found && typeof found.invoke === "function" ? found : null;
}

function call(command: string, args?: Record<string, unknown>): void {
  try {
    void Promise.resolve(internals()?.invoke(command, args)).catch(() => undefined);
  } catch {
    /* the shell refused or is gone: the page works the same without it */
  }
}

/** A shell command's answer, or null in a browser or when the shell refuses. */
export async function ask<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    const found = internals();
    return found ? ((await found.invoke(command, args)) as T) : null;
  } catch {
    return null;
  }
}

export interface DesktopEntryStatus {
  outcome: "none" | "added" | "updated" | "kept" | "off" | "failed";
  appimage: boolean;
  enabled: boolean;
  path: string;
}

export const desktopEntry = (): Promise<DesktopEntryStatus | null> => ask<DesktopEntryStatus>("desktop_entry_status");
export const setDesktopEntry = (on: boolean): Promise<string | null> => ask<string>("desktop_entry_set", { on });

const isMac = (): boolean => /Mac/.test(navigator.platform) || /Mac/.test(navigator.userAgent);

/** The desktop app on Linux, where Preferences offers the desktop's own titlebar. */
export const isLinuxDesktop = (): boolean => internals() !== null && !isMac() && /Linux/.test(navigator.platform) && !/Android/.test(navigator.userAgent);

/** The shell opened this window with the desktop's titlebar (Linux, chosen in Preferences): the page's row of menus sits under it. */
const usesDesktopTitlebar = (): boolean => (window as unknown as { __FORMWAV_DESKTOP_TITLEBAR?: boolean }).__FORMWAV_DESKTOP_TITLEBAR === true;

/** The menus live in the macOS system menu bar: only in the desktop app on a Mac (elsewhere, and in a browser, the page keeps its own). */
export const wantsNativeMenus = (): boolean => internals() !== null && isMac();

/** Hands the shell the page's menus (labels, ids, shortcuts) for the system menu bar; the shell builds them, the page gets no menu API. */
export function setNativeMenu(menus: unknown[]): void {
  call("set_menu", { menus });
}

/** The standard edit action (undo, redo, cut, copy, paste, select-all) to the focused text field, through the shell. */
export function textEdit(action: string): void {
  call("text_edit", { action });
}

const WIN_ICONS = {
  min: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"></path></svg>',
  max: '<svg class="fw-cap-max" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.2"></rect></svg>' +
    '<svg class="fw-cap-restore" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5.5" width="7" height="7" rx="1.2"></rect><path d="M5.5 5.5V4.7A1.2 1.2 0 0 1 6.7 3.5h5.6a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2h-.8"></path></svg>',
  close: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"></path></svg>',
};

const TEXT_EDITS = new Set(["undo", "redo", "cut", "copy", "paste", "select-all"]);
const NOT_TEXT = new Set(["button", "checkbox", "radio", "range", "color", "file", "submit", "reset", "image"]);

export function textFieldFocused(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
  if (active instanceof HTMLInputElement) return !NOT_TEXT.has(active.type) && !active.readOnly && !active.disabled;
  return active instanceof HTMLElement && active.isContentEditable;
}

function windowCall(command: string): void {
  const label = internals()?.metadata?.currentWindow?.label ?? "main";
  call(`plugin:window|${command}`, { label });
}

function mountCaptionButtons(actions: HTMLElement): void {
  const box = document.createElement("span");
  box.className = "fw-caption";
  box.setAttribute("role", "group");
  box.innerHTML =
    `<button class="fw-cap-btn" type="button" data-action="win-min" aria-label="Minimize" title="Minimize">${WIN_ICONS.min}</button>` +
    `<button class="fw-cap-btn" type="button" data-action="win-max" aria-label="Maximize" title="Maximize">${WIN_ICONS.max}</button>` +
    `<button class="fw-cap-btn fw-cap-close" type="button" data-action="win-close" aria-label="Close" title="Close">${WIN_ICONS.close}</button>`;
  actions.append(box);
  const maxButton = box.querySelector<HTMLElement>('[data-action="win-max"]');
  const look = (): void => {
    const shell = internals();
    if (!shell || !maxButton) return;
    const label = shell.metadata?.currentWindow?.label ?? "main";
    void Promise.resolve(shell.invoke("plugin:window|is_maximized", { label }))
      .then((on) => { maxButton.dataset.maximized = on ? "1" : "0"; })
      .catch(() => undefined);
  };
  box.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-action]") : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === "win-min") windowCall("minimize");
    else if (action === "win-max") { windowCall("toggle_maximize"); window.setTimeout(look, 150); }
    else if (action === "win-close") windowCall("close");
  });
  window.addEventListener("resize", look, { passive: true });
  look();
}

/** The Window menu, before Help in the desktop app on every system (on macOS it goes to the system menu bar with the
 *  rest): minimize, maximize or restore, and close, which asks about unsaved changes first like the close button. */
function mountWindowMenu(host: HTMLElement): void {
  const help = [...host.querySelectorAll<HTMLElement>(".fw-topbar .fw-menu")].find((m) => m.querySelector('.fw-menu-pop[aria-label="Help"]'));
  if (!help || host.querySelector('.fw-topbar .fw-menu-pop[aria-label="Window"]')) return;
  const menu = document.createElement("div");
  menu.className = "fw-menu";
  menu.innerHTML =
    `<button type="button" class="fw-menu-btn" aria-haspopup="menu" aria-expanded="false">Window</button><div class="cv-menu fw-menu-pop" role="menu" aria-label="Window" hidden>` +
    `<button class="fw-ibtn" type="button" role="menuitem" data-win="minimize" title="Minimize the window"><span>Minimize</span></button>` +
    `<button class="fw-ibtn" type="button" role="menuitem" data-win="toggle_maximize" title="Fill the screen with the window, or give it back its size"><span>Maximize or restore</span></button>` +
    `<button class="fw-ibtn" type="button" role="menuitem" data-win="close" title="Close the window; unsaved changes are asked about first"><span>Close window</span></button></div>`;
  help.before(menu);
  menu.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-win]")?.dataset.win : undefined;
    if (action) windowCall(action);
  });
  mountMenu(menu);
}

function mirrorTitle(): void {
  let last = "";
  const send = (): void => {
    if (document.title === last) return;
    last = document.title;
    call("set_window_title", { title: last });
  };
  const watch = new MutationObserver(send);
  const title = document.querySelector("title");
  if (title) watch.observe(title, { childList: true, characterData: true, subtree: true });
  else watch.observe(document.head, { childList: true });
  send();
}

function listenMenu(host: HTMLElement): void {
  const shell = internals();
  if (!shell) return;
  const handler = shell.transformCallback((event) => {
    const id = String(event.payload);
    if (TEXT_EDITS.has(id) && textFieldFocused()) { call("text_edit", { action: id }); return; }
    const claimed = !host.dispatchEvent(new CustomEvent("fw-desktop-menu", { detail: id, cancelable: true }));
    // An edit item nobody answered goes to the web view like the context menu's, so Copy still copies a selection.
    if (!claimed && TEXT_EDITS.has(id)) call("text_edit", { action: id });
  });
  call("plugin:event|listen", { event: "fw-menu", target: { kind: "Any" }, handler });
}

/** Mounts the desktop window chrome once. Does nothing outside the desktop app. */
export function mountDesktop(host: HTMLElement): void {
  if (!internals()) return;
  const root = document.documentElement;
  const header = host.querySelector<HTMLElement>(".fw-topbar");
  mountWindowMenu(host);
  if (isMac()) {
    root.classList.add("has-overlay-titlebar", "has-native-menus");
    listenMenu(host);
  } else if (usesDesktopTitlebar()) {
    root.classList.add("has-desktop-titlebar");
  } else {
    const actions = host.querySelector<HTMLElement>(".fw-topbar-actions");
    if (actions && !actions.querySelector(".fw-caption")) mountCaptionButtons(actions);
    root.classList.add("has-caption-buttons");
  }
  if (header && !usesDesktopTitlebar()) {
    // Tauri drags (and maximizes on a double click) only from an element carrying the attribute itself, so the header and
    // its empty containers carry it; buttons and fields inside them do not and keep their clicks.
    for (const el of [header, ...header.querySelectorAll<HTMLElement>(".fw-titlebar-left, .fw-topbar-mid, .fw-topbar-actions")]) {
      el.setAttribute("data-tauri-drag-region", "");
    }
  }
  mirrorTitle();
  guardClose();
}

/** Issue #48: every close of the window (its button, Alt F4, the window manager) is held by the shell and asked here
 *  first; the page answers close or stay. Armed once the listeners are in place, so a page that cannot ask never traps it;
 *  an armed page also hears of a .fmw opened with the app (fw-open-file) and asks, where the shell would replace it. */
function guardClose(): void {
  const shell = internals();
  if (!shell) return;
  let asking = false;
  const hold = () => call("close_guard", { action: "ask" });
  const handler = shell.transformCallback(() => {
    if (asking) return hold();
    asking = true;
    void confirmClose(hold)
      .then((ok) => call("close_guard", { action: ok ? "close" : "stay" }))
      .catch(() => call("close_guard", { action: "stay" }))
      .finally(() => {
        asking = false;
      });
  });
  const listen = (event: string, to: number) => shell.invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler: to });
  void Promise.all([listen("fw-close-requested", handler), listen("fw-open-file", shell.transformCallback((event) => openGivenFile(String(event.payload))))])
    .then(() => call("close_guard", { action: "ready" }))
    .catch(() => undefined);
}

/** Tells the shell the page has drawn (call right after the reveal): one frame later, so the splash ends on a painted page. */
export function desktopReady(): void {
  if (!internals()) return;
  requestAnimationFrame(() => call("app_ready"));
  void desktopEntry().then((status) => {
    if (status?.outcome !== "added") return;
    toast(t("FormWav was added to your applications menu. You can remove it now or turn this off at any time in Settings."), "app", { label: t("Remove"), run: () => void setDesktopEntry(false) });
  });
}
