/**
 * The window of one clip or picture as it is shown: the part of the video its box covers, drawn at a few moments of its
 * play side by side, above the whole picture of its file with the part the box keeps outlined. For a window that crops
 * ("fit": "cover" in a box of other proportions), it shows what is kept and what is cut, so that whoever looks can
 * judge whether the shot's focus is inside and move the crop ("focus") when it is not. It knows no subject.
 */
import type { Runtime } from '../../runtime';
import { withTempDir } from '../host';
import { extractFrames } from '../media/decode';
import { probe, runFfmpegOk } from '../media/ffmpeg';
import { coverCut, windowOf } from '../timeline/clock';
import { sourceFrame } from '../timeline/footage';
import { LOOK_JPEG, LOOK_MAX_PIXELS } from '../look/sheets';
import { openSession } from './session';

/** count frames spread over [start, end): the middle of each of count equal parts. */
export const windowMoments = (start: number, end: number, count: number): number[] =>
  [...new Set(Array.from({ length: count }, (_v, i) => start + Math.floor(((i + 0.5) * Math.max(1, end - start)) / count)))];

export interface WindowSheet {
  out: string;
  frames: number[];
  /** The source frame of the picture under the strip (a clip's, at the middle moment). */
  sourceFrame?: number;
  /** The share of the picture's width and height the box keeps, and the outline on it in its pixels [x, y, w, h]. */
  kept: [number, number];
  outline: [number, number, number, number];
  size: { width: number; height: number };
}

const even = (v: number): number => Math.max(2, 2 * Math.round(v / 2));

/** The strip of window crops, then the outlined picture, both SHEET_WIDTH wide, scaled down to the size a model looks at. */
const compose = async (rt: Runtime, crops: string[], cropBox: [number, number, number, number], picture: string, outline: [number, number, number, number], out: string): Promise<void> => {
  const [cx, cy, cw, ch] = cropBox.map(Math.round) as [number, number, number, number];
  const strip = crops.map((_f, i) => '[' + i + ':v]crop=' + even(cw) + ':' + even(ch) + ':' + cx + ':' + cy + ',scale=-2:480[c' + i + ']').join(';');
  const row = crops.length > 1 ? crops.map((_f, i) => '[c' + i + ']').join('') + 'hstack=inputs=' + crops.length + ',scale=1440:-2[top]' : '[c0]scale=1440:-2[top]';
  const [x, y, w, h] = outline.map(Math.round) as [number, number, number, number];
  const line = Math.max(3, Math.round(Math.max(w, h) / 150));
  const below = '[' + crops.length + ':v]drawbox=x=' + x + ':y=' + y + ':w=' + w + ':h=' + h + ':color=yellow@0.95:t=' + line + ',scale=1440:-2[bottom]';
  const fit = "scale='if(gt(iw*ih," + LOOK_MAX_PIXELS + "),2*trunc(sqrt(" + LOOK_MAX_PIXELS + "*iw/ih)/2),iw)':-2:flags=area";
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', ...[...crops, picture].flatMap((f) => ['-i', f]), '-filter_complex', strip + ';' + row + ';' + below + ';[top][bottom]vstack=inputs=2,' + fit, '-frames:v', '1', ...LOOK_JPEG, out]);
};

/**
 * Writes the sheet of the window `id` (a video or image track, or a segment whose base is a picture or footage) to out,
 * a JPEG. projectDir and out: as the user typed them.
 */
export const windowSheet = async (rt: Runtime, o: { projectDir: string; id: string; out: string; count?: number }): Promise<WindowSheet> => {
  const session = await openSession(rt, o.projectDir, { reuse: false });
  try {
    const r = session.resolved;
    const win = windowOf(r, o.id);
    if (!win) throw new Error('There is no video or image track, and no segment with a picture or footage base, with the id "' + o.id + '". Give the id of a track or a segment of video.json.');
    const root = rt.path.resolve(rt.cwd, o.projectDir), file = rt.path.resolve(root, win.src);
    const frames = windowMoments(win.start, win.end, Math.max(1, Math.min(8, o.count ?? 6)));
    const p = await probe(rt, file);
    const size = { width: p.width, height: p.height };
    const sx = session.width / r.canvas.width, sy = session.height / r.canvas.height;
    const cropBox: [number, number, number, number] = [win.box[0] * r.canvas.width * sx, win.box[1] * r.canvas.height * sy, win.box[2] * r.canvas.width * sx, win.box[3] * r.canvas.height * sy];
    const cut = win.fit === 'cover' ? coverCut(size.width, size.height, win.box[2] * r.canvas.width, win.box[3] * r.canvas.height, win.focus) : { kept: [1, 1] as [number, number], left: 0, top: 0 };
    const outline: [number, number, number, number] = [cut.left * size.width, cut.top * size.height, Math.min(1, cut.kept[0]) * size.width, Math.min(1, cut.kept[1]) * size.height];
    const middle = frames[Math.floor(frames.length / 2)] ?? win.start;
    const footage = win.play ? r.footage?.[win.play.material] : undefined;
    const shown = win.play && footage ? sourceFrame(win.play, footage, r.canvas.fps, middle) : undefined;
    return await withTempDir(rt, 'popost-video-window-', async (dir) => {
      const crops: string[] = [];
      for (const [i, n] of frames.entries()) {
        const f = rt.path.join(dir, 'w' + i + '.png');
        await rt.fs.writeFile(f, await session.frame(n, 'png'));
        crops.push(f);
      }
      const picture = shown === undefined ? file : ((await extractFrames(rt, file, [shown], rt.path.join(dir, 'src'))).get(shown) as string);
      const out = rt.path.resolve(rt.cwd, o.out);
      await compose(rt, crops, cropBox, picture, outline, out);
      return { out: o.out, frames, ...(shown === undefined ? {} : { sourceFrame: shown }), kept: [Math.round(Math.min(1, cut.kept[0]) * 1000) / 1000, Math.round(Math.min(1, cut.kept[1]) * 1000) / 1000], outline: outline.map(Math.round) as [number, number, number, number], size };
    });
  } finally {
    await session.close();
  }
};
