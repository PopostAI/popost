/**
 * What a review of a render looks at: every shot (a segment of the timeline) and every transition (the change into a
 * segment that is not a cut, frames a .. a+F-1), each with its frames and the state of its picture, a hash of the
 * keys of its frames (render/chunks.ts, frameKey: the page's state of each frame, the bytes of the files it shows).
 * A key holds no render setting, so one state is one picture at any scale, and a shot a fix left alone keeps its
 * state in the next render: a look at it once is enough (render/record.ts). A render that kept no keys (--no-reuse,
 * POPOST_VIDEO_CACHE=off) gives no state: each of its shots is new until a look at that render covers it.
 */
import { sha256 } from '../../core/util';
import type { Resolved } from '../types';

export interface PictureUnit {
  /** The segment's id; a transition has the id of the segment it leads into. */
  id: string;
  /** The shot's number from 1 (its place in the timeline); a transition has the number of the shot it leads into. */
  n: number;
  kind: 'shot' | 'transition';
  /** Frames from .. to-1 of the render. */
  from: number;
  to: number;
  /** The state of its picture: 16 hex digits, the same for the same picture in any render of the project. */
  state?: string;
}

/** Hex digits kept of a state: enough to tell a project's pictures apart, short enough to keep the record small. */
const STATE = 16;

/** The shots and transitions of a resolved timeline in timeline order; keys: the key of every frame, when the render kept them. */
export const unitsOf = (r: Pick<Resolved, 'frames' | 'segments'>, keys?: readonly string[]): PictureUnit[] => {
  const known = keys !== undefined && keys.length >= r.frames;
  const state = (from: number, to: number): { state?: string } => (known && to > from ? { state: sha256(keys.slice(from, to).join('\n')).slice(0, STATE) } : {});
  return r.segments.flatMap((s, k): PictureUnit[] => {
    const t = s.transition;
    const from = t ? Math.max(0, t.a) : 0, to = t ? Math.min(r.frames, t.a + t.frames) : 0;
    return [
      ...(t && to > from ? [{ id: s.id, n: k + 1, kind: 'transition' as const, from, to, ...state(from, to) }] : []),
      { id: s.id, n: k + 1, kind: 'shot' as const, from: s.start, to: s.end, ...state(s.start, s.end) },
    ];
  });
};

/** The units that show at least one of these frames. */
export const unitsShowing = <U extends Pick<PictureUnit, 'from' | 'to'>>(units: readonly U[], frames: readonly number[]): U[] =>
  units.filter((u) => frames.some((f) => f >= u.from && f < u.to));

const r2 = (v: number): number => Math.round(v * 100) / 100;

/** A unit as a review names it: the shot (or the transition into it) by number and id, and its seconds in the render. */
export const unitEntry = (u: Omit<PictureUnit, 'state'>, fps: number): Record<string, unknown> => ({
  ...(u.kind === 'shot' ? { shot: u.n, id: u.id } : { transition: u.n, into: u.id }),
  seconds: [r2(u.from / fps), r2(u.to / fps)],
});

/** Three frames of a shot (a quarter, a half, three quarters in, as look's sheets of shots), or the first, middle and last of a transition. */
export const unitFrames = (u: Pick<PictureUnit, 'kind' | 'from' | 'to'>): number[] => {
  const last = Math.max(u.from, u.to - 1);
  const picks = u.kind === 'shot' ? [1, 2, 3].map((k) => Math.round(u.from + ((u.to - u.from) * k) / 4)) : [u.from, Math.round((u.from + last) / 2), last];
  return [...new Set(picks.map((f) => Math.min(last, Math.max(u.from, f))))];
};
