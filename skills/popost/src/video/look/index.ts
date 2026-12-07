/**
 * Pictures of a video for whoever looks at them, now usually the agent that writes the fill and the scenes: three
 * frames of every shot and a sheet with the three side by side (and of a render's transitions, a sheet of each), or
 * the frames at given moments. With a second video,
 * each picture is the first video's frame beside the other's frame at the same share of its length, labelled A and B,
 * so that a re-creation can be held against its reference although their lengths differ (or beside the other's frame
 * at a moment of its own, the matching moment compare names). Frames come from
 * one exact source-frame extraction per video; ffmpeg joins them. Prints nothing: the caller reports the files.
 */
import type { Runtime } from '../../runtime';
import { withTempDir } from '../host';
import { extractFrames, thumbSize } from '../media/decode';
import { probe, runFfmpegOk } from '../media/ffmpeg';
import { unitFrames, type PictureUnit } from '../render/units';
import { lookTimes } from '../scene/pictures';
import { LOOK_JPEG, LOOK_MAX_PIXELS } from './sheets';

export type Part = 'a' | 'b' | 'c';

/**
 * One frame to show: the file name it gets (without extension) and where it is in the first video; against: the
 * other video's frame to show beside it, when it is not the one at the same share of its length. transition: the frame
 * is one of a transition's (into the shot of that number), put on a sheet with the others of it.
 */
export interface LookMoment { name: string; frame: number; shot?: number; transition?: number; part?: Part; against?: number }

export interface LookPicture {
  file: string;
  /** The frame of the first video, and its time in seconds. */
  frame: number;
  second: number;
  /** The shot (from 1) and which of its three frames, for a shot's pictures; the transition into a shot, for a transition's. */
  shot?: number;
  transition?: number;
  part?: Part;
  /** With a second video: its frame at the same share of its length (B, on the right). */
  against?: { frame: number; second: number };
}

/** A sheet of a shot's three pictures (shot-NN.jpg), or of a transition's (transition-NN.jpg, NN the shot it leads into). */
export interface LookSheet { file: string; shot?: number; transition?: number; pictures: string[] }

export interface LookResult { pictures: LookPicture[]; sheets: LookSheet[] }

export interface LookOptions {
  video: string;
  outDir: string;
  moments: LookMoment[];
  /** Shown beside every frame, at the same share of its length. */
  against?: string;
  /** Width of one frame in pixels. Default 480. */
  width?: number;
}

const two = (n: number): string => String(n).padStart(2, '0');
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Three moments of every shot (frames start .. end-1), at the times the plan step looks at: a quarter, a half and three
 * quarters of the way through, away from the transitions at its two ends. Named shot-NN-a, -b, -c (NN from 01).
 */
export const shotMoments = (shots: readonly { start: number; end: number }[]): LookMoment[] =>
  shots.flatMap((s, k) => lookTimes(s.start, s.end, 3).map((t, j): LookMoment => {
    const part = (['a', 'b', 'c'] as const)[j] ?? 'a';
    return { name: 'shot-' + two(k + 1) + '-' + part, frame: clamp(Math.round(t), s.start, Math.max(s.start, s.end - 1)), shot: k + 1, part };
  }));

/**
 * The frames of shots and transitions of a render (render/units.ts): three of every shot, named shot-NN-a/-b/-c as
 * shotMoments names them, and the first, middle and last of every transition, transition-NN-a/-b/-c (NN the shot it
 * leads into), so that each gets a sheet.
 */
export const unitMoments = (units: readonly Pick<PictureUnit, 'kind' | 'n' | 'from' | 'to'>[]): LookMoment[] =>
  units.flatMap((u) => unitFrames(u).map((frame, j): LookMoment => {
    const part = (['a', 'b', 'c'] as const)[j] ?? 'a';
    return { name: u.kind + '-' + two(u.n) + '-' + part, frame, ...(u.kind === 'shot' ? { shot: u.n } : { transition: u.n }), part };
  }));

/** The frames at these seconds of a video of `frames` frames at `fps`, named at-01, at-02 … in the order given. */
export const secondMoments = (seconds: readonly number[], fps: number, frames: number): LookMoment[] =>
  seconds.map((s, i) => ({ name: 'at-' + two(i + 1), frame: clamp(Math.round(s * fps), 0, Math.max(0, frames - 1)) }));

/** A letter of 5 x 7 cells, row by row. ffmpeg's drawtext needs a font library many builds lack; boxes need nothing. */
const GLYPHS: Record<'A' | 'B', string[]> = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
};

/** drawbox filters that write a white letter on a dark square in the top left corner of a picture `height` high. */
export const labelFilter = (letter: 'A' | 'B', height: number): string => {
  const s = Math.max(2, Math.round(height / 60));
  const box = (x: number, y: number, w: number, h: number, color: string): string => 'drawbox=x=' + x + ':y=' + y + ':w=' + w + ':h=' + h + ':color=' + color + ':t=fill';
  const cells = GLYPHS[letter].flatMap((row, y) => [...row.matchAll(/#+/g)].map((m) => box(2 * s + (m.index ?? 0) * s, 2 * s + y * s, m[0].length * s, s, 'white')));
  return [box(s, s, 7 * s, 9 * s, 'black@0.6'), ...cells].join(',');
};

const JPEG = LOOK_JPEG;

/** The first video's frame beside the other's, both `height` high, labelled A and B. */
const pair = async (rt: Runtime, a: string, b: string, height: number, out: string): Promise<void> => {
  const side = (i: number, letter: 'A' | 'B'): string => '[' + i + ':v]scale=-2:' + height + ',' + labelFilter(letter, height) + '[' + letter + ']';
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-i', a, '-i', b, '-filter_complex', side(0, 'A') + ';' + side(1, 'B') + ';[A][B]hstack=inputs=2', '-frames:v', '1', ...JPEG, out]);
};

/**
 * The pictures of one shot side by side, scaled down to about LOOK_MAX_PIXELS when larger (three pairs of wide frames):
 * a model scales a larger picture down after it was sent, so the pixels above it are sent and thrown away.
 */
const sheet = async (rt: Runtime, files: string[], out: string): Promise<void> => {
  const fit = "scale='if(gt(iw*ih," + LOOK_MAX_PIXELS + "),2*trunc(sqrt(" + LOOK_MAX_PIXELS + "*iw/ih)/2),iw)':-1:flags=area";
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', ...files.flatMap((f) => ['-i', f]), '-filter_complex', files.map((_f, i) => '[' + i + ':v]').join('') + 'hstack=inputs=' + files.length + ',' + fit, '-frames:v', '1', ...JPEG, out]);
};

/** Writes one JPEG per moment into outDir (a pair with `against`), a sheet for every shot that has all three frames, and one for every transition. */
export const lookAt = async (rt: Runtime, o: LookOptions): Promise<LookResult> => {
  const width = o.width ?? 480;
  const a = await probe(rt, o.video);
  const b = o.against === undefined ? undefined : await probe(rt, o.against);
  // A pair is as high as the first video's frame; the other's frame is scaled to that height.
  const { height } = thumbSize(a.width, a.height, width);
  const against = o.against;
  await rt.fs.mkdir(o.outDir);
  const pictures: LookPicture[] = [];
  await withTempDir(rt, 'popost-video-look-', async (dir) => {
    const left = await extractFrames(rt, o.video, o.moments.map((m) => m.frame), rt.path.join(dir, 'a'), width);
    const others = b ? o.moments.map((m) => clamp(m.against ?? Math.round((m.frame / Math.max(1, a.frames)) * b.frames), 0, Math.max(0, b.frames - 1))) : [];
    const right = b && against !== undefined ? await extractFrames(rt, against, others, rt.path.join(dir, 'b'), width) : undefined;
    for (const [i, m] of o.moments.entries()) {
      const file = rt.path.join(o.outDir, m.name + '.jpg');
      const where = { ...(m.shot === undefined ? {} : { shot: m.shot }), ...(m.transition === undefined ? {} : { transition: m.transition }), ...(m.part ? { part: m.part } : {}) };
      if (!b || against === undefined) {
        const picture = left.get(m.frame) as string;
        if (rt.fs.copyFile) await rt.fs.copyFile(picture, file);
        else await rt.fs.writeFile(file, await rt.fs.readFile(picture));
        pictures.push({ file, frame: m.frame, second: r3(m.frame / a.fps), ...where });
        continue;
      }
      const other = others[i] as number;
      await pair(rt, left.get(m.frame) as string, right?.get(other) as string, height, file);
      pictures.push({ file, frame: m.frame, second: r3(m.frame / a.fps), ...where, against: { frame: other, second: r3(other / b.fps) } });
    }
  });
  const sheets: LookSheet[] = [];
  for (const shot of [...new Set(pictures.flatMap((p) => (p.shot === undefined ? [] : [p.shot])))]) {
    const mine = pictures.filter((p) => p.shot === shot).map((p) => p.file);
    if (mine.length !== 3) continue;
    const file = rt.path.join(o.outDir, 'shot-' + two(shot) + '.jpg');
    await sheet(rt, mine, file);
    sheets.push({ file, shot, pictures: mine });
  }
  for (const transition of [...new Set(pictures.flatMap((p) => (p.transition === undefined ? [] : [p.transition])))]) {
    const mine = pictures.filter((p) => p.transition === transition).map((p) => p.file);
    if (mine.length < 2) continue;
    const file = rt.path.join(o.outDir, 'transition-' + two(transition) + '.jpg');
    await sheet(rt, mine, file);
    sheets.push({ file, transition, pictures: mine });
  }
  return { pictures, sheets };
};
