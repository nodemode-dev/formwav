/**
 * P1: scales for the note editor's highlighting: each a set of semitones above its root. Pure, no session state.
 */

export type ScaleId =
  | "major"
  | "minor"
  | "harmonic-minor"
  | "melodic-minor"
  | "dorian"
  | "phrygian"
  | "lydian"
  | "mixolydian"
  | "locrian"
  | "major-pentatonic"
  | "minor-pentatonic"
  | "blues";

export const SCALES: Readonly<Record<ScaleId, { name: string; steps: readonly number[] }>> = {
  major: { name: "Major", steps: [0, 2, 4, 5, 7, 9, 11] },
  minor: { name: "Natural minor", steps: [0, 2, 3, 5, 7, 8, 10] },
  "harmonic-minor": { name: "Harmonic minor", steps: [0, 2, 3, 5, 7, 8, 11] },
  "melodic-minor": { name: "Melodic minor", steps: [0, 2, 3, 5, 7, 9, 11] },
  dorian: { name: "Dorian", steps: [0, 2, 3, 5, 7, 9, 10] },
  phrygian: { name: "Phrygian", steps: [0, 1, 3, 5, 7, 8, 10] },
  lydian: { name: "Lydian", steps: [0, 2, 4, 6, 7, 9, 11] },
  mixolydian: { name: "Mixolydian", steps: [0, 2, 4, 5, 7, 9, 10] },
  locrian: { name: "Locrian", steps: [0, 1, 3, 5, 6, 8, 10] },
  "major-pentatonic": { name: "Major pentatonic", steps: [0, 2, 4, 7, 9] },
  "minor-pentatonic": { name: "Minor pentatonic", steps: [0, 3, 5, 7, 10] },
  blues: { name: "Blues", steps: [0, 3, 5, 6, 7, 10] },
};

export const SCALE_IDS = Object.keys(SCALES) as ScaleId[];

export const ROOT_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

const ROOT_OF: Readonly<Record<string, number>> = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4, "E#": 5, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11, "B#": 0 };

export function isScaleId(v: unknown): v is ScaleId {
  return typeof v === "string" && v in SCALES;
}

/** A key's name as the session keeps it ("E minor", "Bb major", "F#m", "C") as a root (0 for C) and a scale. */
export function parseKey(name: string | null | undefined): { root: number; scale: ScaleId } | null {
  const m = (name ?? "").trim().match(/^([A-G][#b]?)\s*(major|minor|maj|min|m)?$/i);
  if (!m) return null;
  const tonic = m[1][0].toUpperCase() + m[1].slice(1);
  const root = ROOT_OF[tonic];
  if (root === undefined) return null;
  return { root, scale: /^(minor|min|m)$/i.test(m[2] ?? "") ? "minor" : "major" };
}

/** Whether `pitch` (a MIDI note) belongs to `scale` built on `root` (0 to 11). */
export function inScale(pitch: number, root: number, scale: ScaleId): boolean {
  const step = (((pitch - root) % 12) + 12) % 12;
  return SCALES[scale].steps.includes(step);
}
