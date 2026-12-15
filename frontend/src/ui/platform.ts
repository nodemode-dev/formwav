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
