import type { Clip, SessionDoc } from "../engine/document";

/** The media a clip plays: its pitched render while it has one. */
export function playedMedia(doc: SessionDoc, clip: Clip): string {
  return clip.pitchMediaId && doc.media[clip.pitchMediaId] ? clip.pitchMediaId : clip.mediaId;
}

/**
 * The pieces of `piece` frames of a media that the next `ahead` samples of the session from `at` play, soonest first and
 * at most `most`: every clip of it, on every track, and past the loop's end what the loop starts again with.
 */
export function wantedPieces(doc: SessionDoc, mediaId: string, at: number, ahead: number, piece: number, most: number): number[] {
  const frames = doc.media[mediaId]?.frames ?? 0;
  const loop = doc.loop?.enabled && doc.loop.end > doc.loop.start && at < doc.loop.end ? doc.loop : null;
  const spans = loop
    ? [
        { from: at, to: Math.min(loop.end, at + ahead), later: 0 },
        { from: loop.start, to: Math.min(loop.end, loop.start + ahead - (loop.end - at)), later: loop.end - at },
      ]
    : [{ from: at, to: at + ahead, later: 0 }];
  const soonest = new Map<number, number>();
  for (const { from, to, later } of spans)
    for (const track of doc.tracks)
      for (const clip of track.clips) {
        const a = Math.max(from, clip.start);
        const b = Math.min(to, clip.start + clip.length);
        if (a >= b || playedMedia(doc, clip) !== mediaId) continue;
        const first = clip.sourceIn + (a - clip.start);
        const last = Math.min(frames, first + (b - a)) - 1;
        // an insert that reads ahead is primed with the moment before the playhead
        const lead = a > clip.start ? Math.min(first, piece / 20) : 0;
        for (let p = Math.floor((first - lead) / piece) * piece; p <= last; p += piece) {
          const when = later + (a - from) + Math.max(0, p - first);
          if (when < (soonest.get(p) ?? Infinity)) soonest.set(p, when);
        }
      }
  return [...soonest].sort((x, y) => x[1] - y[1]).slice(0, most).map(([p]) => p);
}
