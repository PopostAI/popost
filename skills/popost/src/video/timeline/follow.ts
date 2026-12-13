/**
 * Lengths that follow speech and footage that plays on, turned into plain numbers before check and resolve. A segment
 * with "follow" (types.ts Follow) lasts from where its clip starts in it to the end of the clip's speech, or of the
 * line "until" names, and a tail of air: never into the next line, never past the clip. A segment base with
 * "in": "continue" starts at the source frame where the segment before stopped showing the same clip, whatever that
 * segment's length. Both are worked out in segment order, so a run of segments over one clip, each to the end of one of
 * its lines, cuts at the clip's own pauses. Then what is placed on a line of speech gets its frames (timeline/lines.ts).
 * Pure: what each clip says is read by project/said.ts. A project with none of these is returned as it is, the same
 * object, so a project with fixed lengths builds exactly as before.
 */
import type { Base, FootageInfo, Problem, Project, Segment, Track } from '../types';
import { error, warning } from '../project/check-common';
import { hasLineSpans, placeLines } from './lines';

/** The tail of air after the last word when "follow" gives none, in seconds of the video. */
export const FOLLOW_TAIL_SECONDS = 0.2;
export const followTail = (fps: number): number => Math.round(FOLLOW_TAIL_SECONDS * fps);

/** One line of a clip's speech receipt, in seconds of the clip: heard there, else the slot it was asked for. */
export interface SaidLine { at: number; to: number; beat?: number; text?: string }

/**
 * What a clip says: its lines in the receipt's order (null for a line that was not heard), the slots they were asked
 * for (null for a line without one), the words heard in it (seconds of the clip; none when it was not measured), and on
 * what basis the times of "lines" are known.
 */
export interface SaidClip { lines: (SaidLine | null)[]; asked: (SaidLine | null)[]; words: readonly { text: string; start: number; end: number }[]; basis: 'measured' | 'asked' }

/** What the clips of a project say, by material id (project/said.ts). A video material not in it has no speech receipt. */
export type SaidTable = Readonly<Record<string, SaidClip>>;

export interface Settled { project: Project; problems: Problem[] }

const continues = (b: Base): boolean => 'material' in b && b.continues === true;

/** Whether anything of the project is timed by speech, so that the build has to read what the clips say. */
export const timedBySpeech = (project: Project): boolean => project.segments.some((s) => s.follow !== undefined || continues(s.base)) || hasLineSpans(project);

/** How a clip plays where a segment follows it: its material, first source frame, speed, and frames into the segment. */
interface Use { material: string; in: number; speed: number; offset: number; name: string }

/** done: the segments before the one being settled, with their lengths (the frames a window that runs on has played by then). */
interface Ctx { project: Project; footage: Readonly<Record<string, FootageInfo>>; said: SaidTable; fps: number; unmeasured: Set<string>; done: Segment[] }

const s2 = (v: number): string => v.toFixed(2) + ' s';
const fileOf = (ctx: Ctx, id: string): string => ctx.project.materials.find((m) => m.id === id)?.file ?? id;

/**
 * A window placed in an earlier segment that stays on screen through this one ("during": { "segment", "through" }):
 * the clip is by now as far as the segments between have played it, so this segment follows it from there. undefined
 * when the window does not run on into the segment, or its clip's rate was not read.
 */
const runsOn = (ctx: Ctx, t: Extract<Track, { type: 'video' }>, s: Segment): Use | undefined => {
  const ids = ctx.project.segments.map((x) => x.id);
  const first = t.during.segment === undefined ? -1 : ids.indexOf(t.during.segment), last = t.during.through === undefined ? -1 : ids.indexOf(t.during.through);
  const k = ctx.done.length, facts = ctx.footage[t.material];
  if (first < 0 || first >= k || last < k || ids[k] !== s.id || !facts || 'error' in facts) return undefined;
  const played = ctx.done.slice(first).reduce((n, x) => n + (x.frames ?? 0), 0) - Math.max(0, t.during.from ?? 0);
  if (played < 0) return undefined;
  const speed = t.speed ?? 1;
  return { material: t.material, in: (t.in ?? 0) + Math.round((played * facts.fps * speed) / ctx.fps), speed, offset: 0, name: '"' + t.id + '"' };
};

/** The clip a following segment follows: the window "clip" names, placed in this segment, or the segment's own footage. */
const useOf = (ctx: Ctx, s: Segment, base: Base, at: string): Use | Problem => {
  const name = s.follow?.clip;
  if (name !== undefined) {
    const t = ctx.project.tracks.find((x): x is Extract<Track, { type: 'video' }> => x.id === name && x.type === 'video');
    if (!t) return error(at + '.clip', 'Segment "' + s.id + '" follows the speech of "' + name + '", which is not a video track of the project.', 'Name the video track (the window) that plays the speaking clip in this segment, or leave "clip" out to follow the segment\'s own footage.', ctx.project.tracks.filter((x) => x.type === 'video').map((x) => x.id));
    const on = runsOn(ctx, t, s);
    if (on) return on;
    if (t.during.segment !== s.id || t.during.phrase !== undefined) return error(at + '.clip', 'Segment "' + s.id + '" follows the speech of "' + name + '", which is not placed in it ("during": { "segment": "' + s.id + '" }).', 'Place the window in this segment, or one that runs on through it ("during": { "segment": "<an earlier segment>", "through": "<this one or a later one>" }), or follow the clip of a window that is.');
    return { material: t.material, in: t.in ?? 0, speed: t.speed ?? 1, offset: Math.max(0, t.during.from ?? 0), name: '"' + name + '"' };
  }
  const m = 'material' in base ? ctx.project.materials.find((x) => x.id === base.material) : undefined;
  if (!('material' in base) || m?.kind !== 'video') return error(at, 'Segment "' + s.id + '" follows the speech of its own footage, and its base is not a clip.', 'Name the window that speaks in it: "follow": { "clip": "<video track id>" }, or give it "frames".');
  return { material: base.material, in: base.in ?? 0, speed: base.speed ?? 1, offset: 0, name: 'its footage' };
};

/** The heard lines with their numbers (from 1). */
const numbered = (lines: readonly (SaidLine | null)[]): { n: number; line: SaidLine }[] =>
  lines.flatMap((line, i) => (line ? [{ n: i + 1, line }] : []));

/** Where the speech a following segment plays ends in the clip, and where the next line starts (seconds of the clip). */
const speechEnd = (said: SaidClip, until: number | undefined, from: number): { end: number; next?: number } | string => {
  const lines = numbered(said.lines);
  if (until !== undefined) {
    if (until > said.lines.length) return '"until": ' + until + ', and the clip has ' + said.lines.length + ' line' + (said.lines.length === 1 ? '' : 's');
    const last = lines.filter((x) => x.n <= until).pop();
    if (!last) return 'none of its lines 1 to ' + until + ' was heard';
    const next = lines.find((x) => x.n > until)?.line.at;
    return { end: last.line.to, ...(next !== undefined ? { next } : {}) };
  }
  const ends = [...said.words.map((w) => w.end), ...lines.map((x) => x.line.to)].filter((t) => t > from);
  return ends.length ? { end: Math.max(...ends) } : 'it says nothing after ' + s2(from) + ' of the clip, where the segment starts it';
};

/** The frames of a following segment: its clip's speech from where the segment starts it, the tail, the clip's end. */
const followFrames = (ctx: Ctx, s: Segment, base: Base, k: number): { frames: number } | Problem => {
  const at = 'segments[' + k + '].follow';
  const use = useOf(ctx, s, base, at);
  if ('level' in use) return use;
  const facts = ctx.footage[use.material], said = ctx.said[use.material], file = fileOf(ctx, use.material);
  if (!facts || 'error' in facts) return error(at, 'Segment "' + s.id + '" follows the speech of "' + file + '", and the file could not be read' + (facts ? ' (' + facts.error + ')' : '') + '.', 'Put the clip in the project and check its path.');
  if (!said) return error(at, 'Segment "' + s.id + '" follows the speech of "' + file + '", which has no speech receipt: nothing says when it speaks.', 'Give it "frames", or follow a clip made with speech.');
  if (said.basis !== 'measured') ctx.unmeasured.add(file);
  const from = use.in / facts.fps, clipEnd = facts.frames / facts.fps;
  const end = speechEnd(said, s.follow?.until, from);
  if (typeof end === 'string') return error(at, 'Segment "' + s.id + '" follows the speech of "' + file + '" (' + use.name + '), and ' + end + '.', 'Write "until" as a line of the clip that it plays, or give the segment "frames".');
  const frames = (seconds: number, round: (x: number) => number): number => round(((seconds - from) / use.speed) * ctx.fps);
  const tail = s.follow?.tail ?? followTail(ctx.fps);
  const want = Math.min(frames(end.end + (tail / ctx.fps) * use.speed, Math.round), end.next !== undefined ? frames(end.next, (x) => Math.floor(x + 1e-6)) : Infinity, frames(clipEnd, (x) => Math.floor(x + 1e-6)));
  return { frames: use.offset + Math.max(1, frames(end.end, (x) => Math.ceil(x - 1e-6)), want) };
};

/** The source frame a base with "in": "continue" starts at: where the segment before stopped showing the same clip. */
const continued = (ctx: Ctx, s: Segment, k: number, before: { material: string; in: number; frames: number; speed: number } | undefined): number | Problem => {
  const at = 'segments[' + k + '].base.in', mine = 'material' in s.base ? s.base.material : '';
  const facts = ctx.footage[mine];
  if (!before || before.material !== mine) return error(at, 'Segment "' + s.id + '" plays its clip on ("in": "continue") from the segment before, which does not show "' + fileOf(ctx, mine) + '".', 'Write the frame of the clip to start at ("in": 0 for its start, frames of the clip at its own rate), or put it after a segment that shows the same clip.');
  if (!facts || 'error' in facts) return error(at, 'Segment "' + s.id + '" plays "' + fileOf(ctx, mine) + '" on ("in": "continue"), and its frame rate was not read.', 'Put the clip in the project and check its path.');
  return before.in + Math.round((before.frames * facts.fps * before.speed) / ctx.fps);
};

/** The base without the "continue" mark, at the frame it starts. */
const placed = (base: Base, from: number | undefined): Base => {
  if (!('material' in base) || from === undefined) return base;
  const { continues: _c, ...rest } = base;
  return { ...rest, in: from };
};

/**
 * Every following length and every "continue" of a project as plain numbers. footage: what the build read from each
 * video material's file (its rate and length); said: what each clip says (project/said.ts). A segment that cannot be
 * settled keeps what it has (a following segment without "frames" gets 1) and an error says why; a length that
 * follows slots that were asked for, not heard, is said once.
 */
export const settleProject = (project: Project, o: { footage: Readonly<Record<string, FootageInfo>>; said: SaidTable }): Settled => {
  if (!timedBySpeech(project)) return { project, problems: [] };
  const segments: Segment[] = [];
  const ctx: Ctx = { project, footage: o.footage, said: o.said, fps: project.canvas.fps, unmeasured: new Set(), done: segments };
  const problems: Problem[] = [];
  let before: { material: string; in: number; frames: number; speed: number } | undefined;
  project.segments.forEach((s, k) => {
    let from: number | undefined;
    if (continues(s.base)) {
      const got = continued(ctx, s, k, before);
      if (typeof got === 'number') from = got; else { problems.push(got); from = 0; }
    }
    const base = placed(s.base, from);
    let frames = s.frames;
    if (s.follow) {
      if (s.frames !== undefined) problems.push(error('segments[' + k + '].frames', 'Segment "' + s.id + '" has "frames" and "follow": its length is one or the other.', 'Remove "frames" to let the length follow the speech, or remove "follow" to fix it.'));
      const got = followFrames(ctx, s, base, k);
      if ('level' in got) problems.push(got); else frames = got.frames;
      frames ??= 1;
    }
    segments.push({ ...s, base, ...(frames !== undefined ? { frames } : {}) });
    before = 'material' in base && frames !== undefined ? { material: base.material, in: base.in ?? 0, frames, speed: base.speed ?? 1 } : undefined;
  });
  if (ctx.unmeasured.size) problems.push(warning('segments', 'Lengths follow the speech of ' + [...ctx.unmeasured].join(', ') + ' by the slots its lines were asked for: what the clip really says was not measured, so a length may cut a word or leave air.', 'Run popost video speech-check <project>: the lengths then follow the words heard.'));
  // With the lengths known, what is placed on a line of speech is placed on frames (timeline/lines.ts).
  const lines = placeLines({ ...project, segments }, o);
  return { project: lines.project, problems: [...problems, ...lines.problems] };
};
