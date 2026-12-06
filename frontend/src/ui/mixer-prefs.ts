export type MixerLayout = "strips" | "strips-tabs" | "strips-wide" | "rows" | "rows-trim";

export const MIXER_LAYOUTS: [MixerLayout, string][] = [
  ["strips", "Strips with inspector"],
  ["strips-tabs", "Strips with tabbed inspector"],
  ["strips-wide", "Strips with two-column inspector"],
  ["rows", "Rows"],
  ["rows-trim", "Rows with pan and trim"],
];

const LAYOUT_KEY = "formwav.mixerLayout";
const listeners = new Set<(layout: MixerLayout) => void>();

const isLayout = (v: string | null): v is MixerLayout => MIXER_LAYOUTS.some(([id]) => id === v);

let current: MixerLayout | null = null;

export function mixerLayout(): MixerLayout {
  if (current) return current;
  try {
    const kept = localStorage.getItem(LAYOUT_KEY);
    current = isLayout(kept) ? kept : "strips";
  } catch {
    current = "strips";
  }
  return current;
}

export function setMixerLayout(layout: string): void {
  if (!isLayout(layout) || layout === mixerLayout()) return;
  current = layout;
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    /* storage blocked: this visit only */
  }
  for (const fn of listeners) fn(layout);
}

export function onMixerLayout(fn: (layout: MixerLayout) => void): void {
  listeners.add(fn);
}
