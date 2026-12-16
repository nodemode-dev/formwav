/**
 * The Android app's window (contract C5). The app sets window.__FORM_PLATFORM__ ({ os, form, keyboard, pointer })
 * before the page's first script and again, with a form-platform event, whenever the window changes size or a
 * keyboard or mouse comes or goes. The root element carries is-android and form-desktop, form-tablet or form-phone, and
 * has-keyboard, so the stylesheets choose the layout: the desktop layout on a wide window with a mouse, a touch-sized
 * one on a tablet, one column on a phone. Nothing changes outside the Android app.
 */
export interface FormPlatform {
  os: string;
  form: "desktop" | "tablet" | "phone";
  keyboard?: boolean;
  pointer?: boolean;
}

export function formPlatform(): FormPlatform | null {
  const found = (window as unknown as { __FORM_PLATFORM__?: FormPlatform }).__FORM_PLATFORM__;
  return found && typeof found.os === "string" ? found : null;
}

export const isAndroid = (): boolean => formPlatform()?.os === "android";

/** What desktop plug-ins mean on Android, in one place for every surface that lists them. */
export const ANDROID_PLUGINS =
  "Plug-ins in the CLAP, VST3, LV2, LADSPA and Audio Unit formats are desktop programs and do not exist on Android; formwav's own effects and instruments work here.";

/** What the Android app's Termux bridge found (its Termux.kt): the command line agents on Termux's PATH, or the steps. */
export interface TermuxState {
  installed?: boolean;
  permitted?: boolean;
  answered?: boolean;
  agents?: { id: string; program: string; label: string }[];
  steps?: string[];
  note?: string;
}
interface AndroidBridge {
  termux(): void;
  termuxStart(id: string): boolean;
}
const bridge = (): AndroidBridge | null => (window as unknown as { FormwavAndroid?: AndroidBridge }).FormwavAndroid ?? null;
const listeners = new Set<(s: TermuxState) => void>();
let lastTermux: TermuxState | null = null;

/** Asks the app which agents Termux has; every listener hears each answer, the latest one first when it subscribes. */
export function onTermux(listener: (s: TermuxState) => void): void {
  listeners.add(listener);
  if (lastTermux) listener(lastTermux);
}

export function probeTermux(): void {
  const b = isAndroid() ? bridge() : null;
  if (!b) return;
  (window as unknown as { __formwavTermux?: (s: TermuxState) => void }).__formwavTermux = (s) => {
    lastTermux = s;
    for (const l of listeners) l(s);
  };
  b.termux();
}

export const startInTermux = (id: string): boolean => bridge()?.termuxStart(id) ?? false;

function apply(): void {
  const p = formPlatform();
  if (p?.os !== "android") return;
  const root = document.documentElement;
  const want = ["is-android", `form-${p.form}`, ...(p.keyboard ? ["has-keyboard"] : [])];
  for (const name of [...root.classList]) if ((name.startsWith("form-") || name === "has-keyboard") && !want.includes(name)) root.classList.remove(name);
  for (const name of want) if (!root.classList.contains(name)) root.classList.add(name);
}

export function mountPlatform(): void {
  apply();
  window.addEventListener("form-platform", apply);
}
