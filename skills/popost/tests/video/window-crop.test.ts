/**
 * The crop of a window (types.ts Focus, timeline/clock.ts coverCut, project/check-window.ts, render/window-sheet.ts): a
 * picture with "fit": "cover" in a box of other proportions keeps only part of it, "focus" says which part, check says
 * how much is cut on which sides, and frame --item writes the sheet of the window as it is drawn.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDiskRuntime, hasChrome } from '../../src/testing/disk';
import { runCli } from '../../src/testing/memory';
import { hasFfmpeg, probe, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { LOOK_MAX_PIXELS } from '../../src/video/look/sheets';
import { openRenderer } from '../../src/video/render/index';
import { parseProject } from '../../src/video/project/schema';
import { retarget, type RetargetPlan } from '../../src/video/retarget/index';
import { shotItemProblems } from '../../src/video/retarget/items';
import { coverCut, fitRect, windowsOf } from '../../src/video/timeline/clock';
import { resolve } from '../../src/video/timeline/resolve';
import type { Measure, Problem, Project, Track } from '../../src/video/types';
import { decodePng, pixelAt, projectDir } from './make-fixtures';

const rt = await createDiskRuntime();
afterAll(async () => { await rt.cleanup(); });
const ready = (await hasFfmpeg(rt)) && hasChrome();

describe('what a cover crop keeps', () => {
  it('a 16:9 picture in a portrait box keeps the middle third of its width; focus moves that third', () => {
    const middle = coverCut(1920, 1080, 324, 576);
    expect(middle.kept[0]).toBeCloseTo(0.3164, 4);
    expect(middle.kept[1]).toBeCloseTo(1, 6);
    expect(middle.left).toBeCloseTo(middle.right, 6);
    const left = coverCut(1920, 1080, 324, 576, [0, 0.5]);
    expect([left.left, left.right]).toEqual([0, expect.closeTo(0.6836, 4)]);
    const right = coverCut(1920, 1080, 324, 576, [1, 0.5]);
    expect(right.right).toBeCloseTo(0, 6);
    // The point focus names stays at the same point of the box: 30% of the picture at 30% of the box.
    const [x, , w] = fitRect(1920, 1080, 324, 576, 'cover', [0.3, 0.5]);
    expect(x + 0.3 * w).toBeCloseTo(0.3 * 324, 6);
    // Contain shows it whole, placed by focus inside the box.
    expect(fitRect(1920, 1080, 324, 576, 'contain', [0.5, 1])).toEqual([0, 576 - 182.25, 324, 182.25]);
  });

  it('video.json takes focus on picture and footage bases and on image and video items, from 0 to 1', () => {
    const p = (focus: unknown): unknown => ({
      version: 1, canvas: { width: 320, height: 180, fps: 30 },
      materials: [{ id: 'clip', kind: 'video', file: 'a.mp4' }, { id: 'pic', kind: 'image', file: 'a.png' }],
      segments: [{ id: 's', frames: 30, base: { material: 'pic', focus } }],
      tracks: [{ id: 'v', type: 'video', material: 'clip', box: [0, 0, 0.2, 1], fit: 'cover', focus, during: { segment: 's' } }, { id: 'i', type: 'image', material: 'pic', box: [0.5, 0, 0.2, 1], focus, during: { segment: 's' } }],
    });
    const ok = parseProject(p([0.2, 0.8]));
    expect(ok.problems.filter((x) => x.level === 'error')).toEqual([]);
    const r = resolve(ok.project as Project, { clip: { width: 640, height: 360, fps: 30, frames: 90, hasAudio: false } });
    expect(windowsOf(r).map((w) => [w.id, w.focus])).toEqual([['v', [0.2, 0.8]], ['i', [0.2, 0.8]], ['s', [0.2, 0.8]]]);
    // The middle is no focus at all: nothing is written for it.
    const plain = resolve(parseProject(p([0.5, 0.5])).project as Project, { clip: { width: 640, height: 360, fps: 30, frames: 90, hasAudio: false } });
    expect(plain.items.map((it) => it.focus)).toEqual([undefined, undefined]);
    expect(parseProject(p([1.2, 0.5])).problems.some((x) => x.level === 'error' && x.at.includes('focus'))).toBe(true);
  });

  it('a fill passes focus, resample and overlay to the base and the items it writes, and refuses wrong values', () => {
    const still = { kind: 'static' as const, zoomPerS: 0, panPerS: [0, 0] as [number, number], confidence: 1 };
    const measure: Measure = {
      version: 1, source: { width: 1280, height: 720, fps: 30, frames: 180, duration: 6, hasAudio: false },
      boundaries: [{ frame: 90, kind: 'cut', start: 89, end: 90, confidence: 1 }],
      shots: [{ index: 0, start: 0, end: 90, camera: still, background: '', palette: [], events: [] }, { index: 1, start: 90, end: 180, camera: still, background: '', palette: [], events: [] }],
      rhythm: { step: 3, change: [] }, signature: { every: 3, width: 16, height: 16, count: 0, data: '' },
    };
    const plan: RetargetPlan = { captions: [], shots: [
      { footage: 'assets/a.mp4', focus: [0.3, 0.5], resample: 'interpolate', overlay: { scene: 'scenes/marks.html', slots: { label: 'New' } } },
      { scene: 'scenes/b.html', items: [{ video: 'assets/host.mp4', box: [0.05, 0.1, 0.3, 0.8], fit: 'cover', focus: [0.5, 0.2], resample: 'interpolate' }] },
    ] };
    const r = retarget({ measure, plan });
    expect(r.problems.filter((x) => x.level === 'error')).toEqual([]);
    expect(r.project?.segments[0]?.base).toMatchObject({ focus: [0.3, 0.5], resample: 'interpolate', overlay: { scene: 'scenes/marks.html', slots: { label: 'New' } } });
    expect(r.project?.tracks.find((t): t is Extract<Track, { type: 'video' }> => t.type === 'video')).toMatchObject({ focus: [0.5, 0.2], resample: 'interpolate' });
    const bad = retarget({ measure, plan: { ...plan, shots: [{ color: '#000', overlay: { scene: 'x.html' } }, { picture: 'a.png', resample: 'interpolate', focus: [2, 0] }] } as unknown as RetargetPlan });
    expect(bad.problems.filter((x) => x.level === 'error').map((x) => x.at).sort()).toEqual(['shots[0].overlay', 'shots[1].focus', 'shots[1].resample']);
    expect(shotItemProblems({ items: [{ image: 'a.png', box: [0, 0, 0.5, 0.5], resample: 'interpolate' }] }, 'shots[0]').map((x) => x.at)).toEqual(['shots[0].items[0].resample']);
  });
});

/** A 320x180 clip in three bands, red, green and blue from left to right: which band a window shows says what it keeps. */
const bands = async (file: string): Promise<void> => {
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=106x180:r=30:d=2', '-f', 'lavfi', '-i', 'color=c=lime:s=108x180:r=30:d=2', '-f', 'lavfi', '-i', 'color=c=blue:s=106x180:r=30:d=2',
    '-filter_complex', '[0:v][1:v][2:v]hstack=inputs=3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', file]);
};

/** A project of 320x180: a portrait window [0.4, 0.05, 0.2, 0.9] (64x162 px) showing the clip with fit and focus. */
const windowProject = (item: Record<string, unknown>): Project => ({
  version: 1, canvas: { width: 320, height: 180, fps: 30 },
  materials: [{ id: 'clip', kind: 'video', file: 'assets/bands.mp4' }],
  segments: [{ id: 'shot', frames: 45, base: { color: '#101010' } }],
  tracks: [{ id: 'window', type: 'video', material: 'clip', box: [0.4, 0.05, 0.2, 0.9], fit: 'cover', during: { segment: 'shot' }, ...item } as Track],
});

describe.skipIf(!ready)('a window as it is drawn', () => {
  it('shows the part focus names, and check says how much is cut on which sides', async () => {
    const shows = async (item: Record<string, unknown>): Promise<{ colour: number[]; problems: Problem[] }> => {
      const dir = await projectDir('popost-window-', windowProject(item));
      await bands(path.join(dir, 'assets', 'bands.mp4'));
      expect((await runCli(rt, ['video', 'check', dir])).code).toBe(0);
      const problems = (rt.json() as { problems: Problem[] }).problems.filter((x) => x.at === 'tracks[0]');
      const renderer = await openRenderer(rt, dir);
      try {
        return { colour: pixelAt(await decodePng(await renderer.frame(10)), 160, 90), problems };
      } finally {
        await renderer.close();
      }
    };
    const middle = await shows({});
    expect(middle.colour[1]).toBeGreaterThan(200);
    expect(middle.problems).toHaveLength(1);
    // 64x162 of a 16:9 picture: 64 / 288 = 22% of its width, the rest cut evenly.
    expect(middle.problems[0]?.message).toContain('keeps 22% of its width, and cuts 39% on the left and 39% on the right');
    expect(middle.problems[0]?.fix).toContain('--item window');
    expect(middle.problems[0]?.fix).toContain('"focus"');
    const left = await shows({ focus: [0, 0.5] });
    expect(left.colour[0]).toBeGreaterThan(200);
    expect(left.problems[0]?.message).toContain('cuts 0% on the left and 78% on the right (focus [0, 0.5])');
    const right = await shows({ focus: [1, 0.5] });
    expect(right.colour[2]).toBeGreaterThan(200);
    // Shown whole there is no crop to name.
    expect((await shows({ fit: 'contain' })).problems).toEqual([]);
  }, 120_000);

  it('frame --item writes the window at a few moments above the whole picture with the kept part outlined', async () => {
    const dir = await projectDir('popost-window-sheet-', windowProject({ focus: [0, 0.5] }));
    await bands(path.join(dir, 'assets', 'bands.mp4'));
    await mkdir(path.join(dir, 'out'));
    expect((await runCli(rt, ['video', 'frame', dir, '--item', 'window', '--out', path.join(dir, 'out', 'window.jpg')])).code).toBe(0);
    const out = rt.json() as { ok: boolean; frames: number[]; sourceFrame: number; kept: number[]; outline: number[]; size: { width: number; height: number } };
    expect(out).toMatchObject({ ok: true, frames: [3, 11, 18, 26, 33, 41], sourceFrame: 26, kept: [0.222, 1], outline: [0, 0, 71, 180], size: { width: 320, height: 180 } });
    // Six crops of 64x162 in a row over the 16:9 picture, the whole scaled to what a model looks at.
    const sheet = await probe(rt, path.join(dir, 'out', 'window.jpg'));
    expect(sheet.width * sheet.height).toBeLessThanOrEqual(LOOK_MAX_PIXELS * 1.01);
    expect(sheet.height / sheet.width).toBeCloseTo((606 + 810) / 1440, 1);
    expect((await runCli(rt, ['video', 'frame', dir, '--item', 'nothing', '--out', path.join(dir, 'out', 'x.jpg')])).code).not.toBe(0);
  }, 120_000);
});
