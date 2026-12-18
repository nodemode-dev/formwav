import type { Engine, SessionDoc } from "../engine";

export const KEPT_SESSION = "Kept the current session; the new one was not opened";

/**
 * Issue #69: whatever replaces the session after waiting on the engine asks once before it starts, about the session
 * as it was then. `before` is that session; one that changed while the engine worked is asked about again.
 */
export function mayReplace(engine: Engine, before: SessionDoc): boolean {
  const now = engine.get("document");
  if (now === before || now.tracks.length === 0) return true;
  return window.confirm("The session changed while the new one was loading. Replace it anyway? The changes will be lost.");
}
