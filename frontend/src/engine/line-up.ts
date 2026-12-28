import { sessionLength, type Clip, type Command, type MediaRef, type SessionDoc, type Track } from "./document";

/** One clip as the engine's line-up job takes it: times in seconds, `in` counted in the clip's own media. */
export interface LineUpClip {
  id: string;
  media: string;
  start: number;
  length: number;
  in: number;
  fixed?: boolean;
}

export interface LineUpItem {
  id: string;
  matched: boolean;
  offset: number;
  start: number;
  confidence: number;
  /** Matched, but this may be another playing of the same sound: to be checked by ear. */
  doubtful: boolean;
  driftPpm: number | null;
  media: MediaRef | null;
  reason: string;
  say: string;
}

export interface LineUpPlan {
  reference: Track;
  clips: LineUpClip[];
  referenceIds: string[];
  /** Clips that cannot take part, each with why: a note clip's sound is its notes, a locked clip stays. */
  left: { clip: Clip; track: Track; why: "notes" | "locked" }[];
  /** The clips as they were when the job was asked for, to see whether an edit came between. */
  before: Map<string, string>;
}

const stamp = (c: Clip) => [c.mediaId, c.start, c.sourceIn, c.length, c.lock ?? ""].join(" ");
const placed = (doc: SessionDoc) => doc.tracks.flatMap((track) => track.clips.map((clip) => ({ track, clip })));

/** What the job listens to: every audio clip on the reference clip's track against the other selected clips, or against
 *  every clip on the other tracks when no other is selected. */
export function planLineUp(doc: SessionDoc, referenceClip: string, selected: readonly string[]): LineUpPlan | null {
  const all = placed(doc);
  const reference = all.find((p) => p.clip.id === referenceClip && !p.clip.notes)?.track;
  if (!reference) return null;
  const elsewhere = all.filter((p) => p.track.id !== reference.id);
  const picked = elsewhere.filter((p) => selected.includes(p.clip.id));
  const others = picked.length ? picked : elsewhere;
  const left: LineUpPlan["left"] = [];
  const clips: LineUpClip[] = [];
  const before = new Map<string, string>();
  const take = (c: Clip) => {
    const rate = doc.media[c.mediaId]?.sampleRate ?? doc.sampleRate;
    clips.push({ id: c.id, media: c.mediaId, start: c.start / doc.sampleRate, length: c.length / doc.sampleRate, in: c.sourceIn / rate, ...(c.warp || c.pitch ? { fixed: true } : {}) });
    before.set(c.id, stamp(c));
  };
  const own = reference.clips.filter((c) => !c.notes);
  own.forEach(take);
  for (const { track, clip } of others) {
    if (clip.notes) left.push({ clip, track, why: "notes" });
    else if (clip.lock) left.push({ clip, track, why: "locked" });
    else take(clip);
  }
  return { reference, clips, referenceIds: own.map((c) => c.id), left, before };
}

/** Whether a clip that took part is still as the job heard it. */
export const unchanged = (doc: SessionDoc, plan: LineUpPlan, id: string): boolean => placed(doc).some((p) => p.clip.id === id && stamp(p.clip) === plan.before.get(id));

/** The report as one undo step. A take that began before the session's start keeps its sound: up to a second of it is
 *  slipped under the start, and for more the whole session moves later (`room`, in samples). */
export function lineUpCommand(doc: SessionDoc, items: readonly LineUpItem[]): { command: Command | null; room: number; noRoom: string[] } {
  const rate = doc.sampleRate;
  const where = new Map(placed(doc).map((p) => [p.clip.id, p]));
  const moves = items.flatMap((item) => {
    const at = where.get(item.id);
    if (!item.matched || !at) return [];
    const old = doc.media[at.clip.mediaId];
    const scale = item.media && old?.frames ? item.media.frames / old.frames : 1;
    return [{ ...at, item, start: Math.round(item.start * rate), length: Math.max(1, Math.round(at.clip.length * scale)), sourceIn: Math.round(at.clip.sourceIn * scale) }];
  });
  const early = Math.max(0, ...moves.map((m) => -m.start));
  const locked = doc.tracks.some((t) => t.clips.some((c) => c.lock));
  const tight = early > rate || moves.some((m) => m.start < 0 && m.length + m.start < 1);
  const room = tight && !locked ? early : 0;
  const commands: Command[] = room ? [{ type: "insert-time", trackIds: doc.tracks.map((t) => t.id), at: 0, length: room, follow: "session" }] : [];
  const noRoom: string[] = [];
  for (const m of moves) {
    const ids = { trackId: m.track.id, clipId: m.clip.id };
    const to = m.start + room;
    if (to < -rate || m.length + Math.min(0, to) < 1) {
      noRoom.push(m.clip.id);
      continue;
    }
    if (m.item.media) commands.push({ type: "set-clip-media", ...ids, media: m.item.media });
    if (to < 0) {
      const media = m.item.media ?? doc.media[m.clip.mediaId];
      const sourceIn = m.sourceIn + Math.round((-to * (media?.sampleRate ?? rate)) / rate);
      const rest = media ? sessionLength(media, rate) - Math.round((sourceIn * rate) / media.sampleRate) : m.length + to;
      commands.push({ type: "set-clip-bounds", ...ids, start: 0, sourceIn, length: Math.max(1, Math.min(m.length + to, rest)) });
    } else if (to !== m.clip.start + room) commands.push({ type: "move-clip", ...ids, start: to });
  }
  return { command: commands.length > (room ? 1 : 0) ? { type: "batch", label: "Lined up by sound", commands } : null, room, noRoom };
}
