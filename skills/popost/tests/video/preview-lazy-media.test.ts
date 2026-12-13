/**
 * The Studio loads media where the playhead is, not all at once when a project opens: the sound of a file near the
 * playhead only (and none for a clip whose sound is off), a waveform for a sound bar in view only, from the server,
 * never by downloading a video for it; the pictures of the shown segments before the first frame and the others
 * afterwards. A sound at its own speed is decoded and started once, on its frame and at its place in the file, a short
 * effect too, and is not started again while it plays; at another preview speed an audio element plays it.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { chromium, type Page } from 'playwright-core';
import { createDiskRuntime } from '../../src/testing/disk';
import { findChromium } from '../../src/render/browser';
import { hasFfmpeg, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { startPreview } from '../../src/video/preview/index';
import { decodedFits } from '../../src/video/preview/shell/studio/audio';
import { wavOf } from '../../src/video/sound/pcm';
import { resolve } from '../../src/video/timeline/resolve';
import type { FootageFacts, Project } from '../../src/video/types';
import { serverProcesses } from './make-fixtures';

const rt = await createDiskRuntime({ processes: serverProcesses });
afterAll(() => rt.cleanup());
const chrome = findChromium(process.env), ffmpeg = await hasFfmpeg(rt);

const tone = (seconds: number, level: number, rate = 8000): Uint8Array => wavOf(Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => (i % 2 ? level : -level)), rate);
const thumbnails = (page: Page) => page.route('**/api/thumbnail?*', (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }));

/**
 * What the Studio's player does: every project file it fetches or loads into an audio element with the frame of the
 * playhead then (__loads), every decoded sound it starts as [seconds of the file, frame, place in the file] (__starts),
 * and the audio elements it makes with their playing events.
 */
const LISTEN = `(() => {
  if (window !== window.top) return;
  window.__loads = []; window.__playing = []; window.__elements = []; window.__starts = [];
  const frame = () => Number(document.querySelector('#slider')?.value ?? -1);
  const file = (a) => decodeURIComponent((a.currentSrc || a.src).split('/project/')[1] ?? '');
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const name = decodeURIComponent(String(typeof input === 'string' ? input : input.url).split('/project/')[1] ?? '');
    if (name) window.__loads.push([name, frame()]);
    return nativeFetch(input, init);
  };
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (when, offset, ...rest) {
    window.__starts.push([this.buffer ? this.buffer.duration : -1, frame(), offset ?? 0]);
    return start.call(this, when, offset, ...rest);
  };
  window.Audio = new Proxy(window.Audio, { construct(t, args, nt) {
    const a = Reflect.construct(t, args, nt); window.__elements.push(a);
    a.addEventListener('loadstart', () => { if (file(a)) window.__loads.push([file(a), frame()]); });
    a.addEventListener('playing', () => window.__playing.push([file(a), frame()]));
    return a;
  } });
})();`;

const sounds = (): Project => ({
  version: 1, canvas: { width: 180, height: 320, fps: 30 },
  materials: [
    { id: 'music', kind: 'audio', file: 'assets/music.wav' }, { id: 'short', kind: 'audio', file: 'assets/short.wav' },
    { id: 'late', kind: 'audio', file: 'assets/late.wav' }, { id: 'clip', kind: 'video', file: 'assets/clip.mp4' },
    { id: 'quiet', kind: 'video', file: 'assets/quiet.mp4' },
    ...Array.from({ length: 10 }, (_, k) => ({ id: 'fx-' + k, kind: 'audio' as const, file: 'assets/fx-' + k + '.wav' })),
  ],
  segments: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, frames: 90, base: { color: '#203040' } })),
  tracks: [
    { id: 'quiet-use', type: 'video', material: 'quiet', box: [0, 0, 1, 0.5], during: { segment: 'a' }, audio: false },
    { id: 'clip-use', type: 'video', material: 'clip', box: [0, 0.5, 1, 0.5], during: { segment: 'c' } },
    { id: 'bgm', type: 'audio', material: 'music', role: 'music', gain: -6 },
    // 0.25 s of sound placed for 2.8 s (84 frames): it must start once, not again and again while its place lasts.
    { id: 'hit', type: 'audio', material: 'short', role: 'sfx', during: { segment: 'b' }, at: 96 },
    { id: 'late-hit', type: 'audio', material: 'late', role: 'sfx', at: 330 },
    ...Array.from({ length: 10 }, (_, k) => ({ id: 'fx-' + k, type: 'audio' as const, material: 'fx-' + k, role: 'sfx' as const, at: 400 + 4 * k })),
  ],
});

describe('a clip whose sound is off', () => {
  it('has no sound in the timeline, so the Studio makes neither an element nor a waveform for it', () => {
    const facts: FootageFacts = { width: 180, height: 320, fps: 30, frames: 120, hasAudio: true };
    const audio = resolve(sounds(), { clip: facts, quiet: facts }).audio.map((a) => a.id);
    expect(audio).toContain('clip-use.audio');
    expect(audio.some((id) => id.startsWith('quiet-use'))).toBe(false);
  });
});

/** The project of sounds(), its files made once (sounds of a few seconds and two small clips with sound). */
let made: Promise<string> | undefined;
const soundsDir = (): Promise<string> => made ??= (async () => {
  const dir = rt.path.join(rt.cwd, 'lazy-sounds'); await rt.fs.mkdir(rt.path.join(dir, 'assets'));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'music.wav'), tone(15, 0.2));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'short.wav'), tone(0.25, 0.8));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'late.wav'), tone(0.3, 0.8));
  for (let k = 0; k < 10; k++) await rt.fs.writeFile(rt.path.join(dir, 'assets', 'fx-' + k + '.wav'), tone(0.2, 0.1 + k / 20));
  for (const name of ['clip', 'quiet'])
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rt.path.join(dir, 'assets', name + '.mp4')]);
  await rt.fs.writeFile(rt.path.join(dir, 'video.json'), JSON.stringify(sounds()));
  return dir;
})();

describe('which sounds the Studio plays decoded', () => {
  const sound = { id: 's', src: 'assets/s.wav', start: 0, gain: 0 };
  it('a sound at its own speed, unless its file could not be decoded', () => {
    expect(decodedFits(sound, 1, undefined)).toBe(true);
    expect(decodedFits(sound, 1, 'loading')).toBe(true);
    expect(decodedFits(sound, 1, 'failed')).toBe(false);
  });
  it('not a sound at another speed: an element keeps its pitch, as the render does', () => {
    expect(decodedFits(sound, 0.5, undefined)).toBe(false);
    expect(decodedFits({ ...sound, speed: 2 }, 1, undefined)).toBe(false);
    expect(decodedFits({ ...sound, speed: 2 }, 0.5, undefined)).toBe(true);
  });
});

describe.skipIf(!chrome || !ffmpeg)('the Studio loads media near the playhead', () => {
  it('loads sounds and waveforms only where they are needed, and starts every sound once on its frame', async () => {
    const server = await startPreview(rt, { projectDir: await soundsDir(), edit: true, cloud: false });
    const browser = await chromium.launch({ executablePath: chrome!, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'en-US' });
      const errors: string[] = [], requests: { url: string; type: string }[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => requests.push({ url: decodeURIComponent(r.url()), type: r.resourceType() }));
      await thumbnails(page); await page.addInitScript(LISTEN);
      await page.goto(server.url);
      await page.waitForSelector('body[data-ready="1"][data-applied="0"]');
      await page.waitForSelector('#lanes .blk.audio.wave-ready');
      await page.waitForTimeout(1500);
      // At frame 0 only the music is near: the effect at 3.2 s, the clip at 6 s and the rest come later.
      expect(await page.evaluate(() => (window as unknown as { __loads: [string, number][] }).__loads)).toEqual([['assets/music.wav', 0]]);
      // Waveforms for the bars in view only, each from the server.
      const bars = await page.evaluate(() => {
        const box = document.querySelector('#timeline')!.getBoundingClientRect();
        const all = Array.from(document.querySelectorAll<HTMLElement>('#lanes .blk.audio'));
        const seen = all.filter((b) => { const r = b.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
        return { all: all.length, seen: seen.length, drawn: all.filter((b) => b.classList.contains('wave-ready')).length };
      });
      expect(bars.all).toBe(14);
      expect(bars.drawn).toBeGreaterThan(0);
      expect(bars.drawn).toBeLessThan(bars.all);
      const peaks = (): string[] => requests.filter((r) => r.url.includes('/api/peaks')).map((r) => r.url.split('file=')[1] ?? '');
      expect(peaks().length).toBeLessThanOrEqual(bars.seen + 1);
      await page.locator('#timeline').evaluate((t) => { t.scrollTop = t.scrollHeight; });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('#lanes .blk.audio')).at(-1)?.classList.contains('wave-ready'));
      await page.locator('#play').click();
      await page.waitForFunction(() => Number(document.querySelector<HTMLInputElement>('#slider')?.value) >= 449, null, { timeout: 30_000 });
      const started = await page.evaluate(() => (window as unknown as { __starts: [number, number, number][] }).__starts);
      /** The starts of the decoded sound whose file is this long (the files of the project differ in length). */
      const starts = (seconds: number, slack = 0.02): [number, number, number][] => started.filter(([d]) => Math.abs(d - seconds) <= slack);
      // Each sound is started once and never again while it plays: nothing is sought on the way.
      expect(starts(15)).toHaveLength(1);
      expect(starts(15)[0]![2]).toBeLessThan(0.2);
      expect(starts(0.25)).toHaveLength(1);
      expect(starts(0.25)[0]![1]).toBeGreaterThanOrEqual(96);
      expect(starts(0.25)[0]![1]).toBeLessThanOrEqual(100);
      expect(starts(0.3)).toHaveLength(1);
      expect(starts(0.3)[0]![1]).toBeLessThanOrEqual(334);
      // The clip's own sound: its video file, decoded; started where the frame is in the file.
      const clip = starts(4, 0.15);
      expect(clip).toHaveLength(1);
      expect(clip[0]![1]).toBeLessThanOrEqual(184);
      expect(Math.abs(clip[0]![2] - (clip[0]![1] - 180) / 30)).toBeLessThan(0.05);
      expect(starts(0.2)).toHaveLength(10);
      const loads = await page.evaluate(() => (window as unknown as { __loads: [string, number][] }).__loads);
      // The late effect was fetched shortly before its sound (2 s), not when the project opened; every file once.
      expect(loads.find(([f]) => f === 'assets/late.wav')?.[1]).toBeGreaterThanOrEqual(330 - 60 - 6);
      expect(new Set(loads.map(([f]) => f)).size).toBe(loads.length);
      // Nothing is ever fetched for the clip without sound, and at its own speed no sound needs an audio element.
      expect(loads.some(([f]) => f === 'assets/quiet.mp4')).toBe(false);
      expect(peaks()).not.toContain('assets/quiet.mp4');
      expect(await page.evaluate(() => (window as unknown as { __elements: unknown[] }).__elements.length)).toBe(0);
      expect(errors).toEqual([]);
    } finally { await browser.close(); await server.close(); }
  });

  it('without /api/peaks (a host that does not forward it) decodes small sound files in the page, in view only, and never a clip', async () => {
    const server = await startPreview(rt, { projectDir: await soundsDir(), edit: true, cloud: false });
    const browser = await chromium.launch({ executablePath: chrome!, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'en-US' });
      const errors: string[] = [], fetched: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => { if (r.resourceType() === 'fetch' && r.url().includes('/project/')) fetched.push(decodeURIComponent(r.url().split('/project/')[1] ?? '')); });
      await thumbnails(page);
      await page.route('**/api/peaks?*', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"success":false}' }));
      await page.goto(server.url);
      await page.waitForSelector('body[data-ready="1"][data-applied="0"]');
      await page.waitForSelector('#lanes .blk.audio.wave-ready');
      await page.waitForTimeout(1000);
      const early = fetched.length;
      // Only files of the bars in view: of the 14 bars, a few.
      expect(early).toBeGreaterThan(0);
      expect(early).toBeLessThan(10);
      await page.locator('#timeline').evaluate((t) => { t.scrollTop = t.scrollHeight; });
      // The last bar is the clip's; the effect bars above it get their waveforms once in view.
      await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLElement>('#lanes .blk.audio')).filter((b) => b.dataset.wave?.endsWith('.wav')).at(-1)?.classList.contains('wave-ready'));
      expect(fetched.length).toBeGreaterThan(early);
      expect(fetched.every((f) => f.endsWith('.wav'))).toBe(true);
      // The clip's own sound has a bar but no waveform: its video file is not downloaded for one.
      const clip = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('#lanes .blk.audio')).filter((b) => b.dataset.wave === 'assets/clip.mp4').map((b) => b.classList.contains('wave-ready')));
      expect(clip).toEqual([false]);
      expect(errors).toEqual([]);
    } finally { await browser.close(); await server.close(); }
  });

  it('decodes the pictures of the shown segments and their neighbours first, the others afterwards', async () => {
    const dir = rt.path.join(rt.cwd, 'lazy-pictures'); await rt.fs.mkdir(rt.path.join(dir, 'assets'));
    for (let k = 0; k < 8; k++)
      await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=1:duration=1,hue=h=' + k * 40, '-frames:v', '1', rt.path.join(dir, 'assets', 'pic-' + k + '.png')]);
    await rt.fs.writeFile(rt.path.join(dir, 'video.json'), JSON.stringify({ version: 1, canvas: { width: 180, height: 320, fps: 30 },
      materials: Array.from({ length: 8 }, (_, k) => ({ id: 'pic-' + k, kind: 'image', file: 'assets/pic-' + k + '.png' })),
      segments: Array.from({ length: 8 }, (_, k) => ({ id: 's' + k, frames: 30, base: { material: 'pic-' + k } })), tracks: [] }));
    const server = await startPreview(rt, { projectDir: dir, edit: true, cloud: false });
    const browser = await chromium.launch({ executablePath: chrome!, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
      await thumbnails(page);
      // Every decode() of a picture in the page, and the moment the shell has its first frame, in order.
      await page.addInitScript(`(() => {
        if (window === window.top) {
          window.__order = [];
          new MutationObserver(() => { if (document.body?.dataset.ready === '1' && !window.__order.includes('ready')) window.__order.push('ready'); }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-ready'] });
          return;
        }
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = function () { window.top.__order.push((this.getAttribute('src') ?? '').split('/').pop()); return decode.call(this); };
      })();`);
      await page.goto(server.url);
      await page.waitForSelector('body[data-ready="1"][data-applied="0"]');
      await page.waitForFunction(() => (window as unknown as { __order: string[] }).__order.length >= 9);
      const order = await page.evaluate(() => (window as unknown as { __order: string[] }).__order);
      expect(order.slice(0, order.indexOf('ready')).sort()).toEqual(['pic-0.png', 'pic-1.png']);
      expect(new Set(order.filter((x) => x !== 'ready'))).toEqual(new Set(Array.from({ length: 8 }, (_, k) => 'pic-' + k + '.png')));
      await page.locator('#jump').fill('225'); await page.locator('#jump').press('Enter');
      await page.waitForSelector('body[data-applied="225"]');
      expect(errors).toEqual([]);
    } finally { await browser.close(); await server.close(); }
  });
});
