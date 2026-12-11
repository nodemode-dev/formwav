import { scaleChord, syncScale, zoomIn, zoomOut, zoomReset } from "./ui-scale";

const ACTIONS: Record<string, () => Promise<number>> = { "zoom-in": zoomIn, "zoom-out": zoomOut, "zoom-reset": zoomReset };

export function mountScale(host: HTMLElement): void {
  for (const [action, run] of Object.entries(ACTIONS)) host.querySelector(`.fw-view-pop [data-action="${action}"]`)?.addEventListener("click", () => void run());
  window.addEventListener("keydown", (e) => {
    if (scaleChord(e)) e.preventDefault();
  });
  void syncScale();
}
