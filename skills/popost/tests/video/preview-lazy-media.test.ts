/**
 * The Studio loads media where the playhead is, not all at once when a project opens: the sound of a file near the
 * playhead only (and none for a clip whose sound is off), a waveform for a sound bar in view only, from the server,
 * never by downloading a video for it; the pictures of the shown segments before the first frame and the others
 * afterwards. A sound at its own speed is decoded and started once, on its frame and at its place in the file, a short
 * effect too, and is not started again while it plays; at another preview speed an audio element plays it. The files
 * of the sounds that start within 20 s are fetched ahead, a few at a time and the nearest first, so a clip's sound is
 * there when the playhead reaches it; pressing play where the sound has not arrived waits for it. Of a clip's video
 * file only the sound of the seconds the timeline uses is read, with ranged requests: never the whole file.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { chromium, type Page } from 'playwright-core';
import { createDiskRuntime } from '../../src/testing/disk';
import { findChromium } from '../../src/render/browser';
import { hasFfmpeg, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { startPreview } from '../../src/video/preview/index';
import { AHEAD_SECONDS, aheadOf, decodedFits } from '../../src/video/preview/shell/studio/audio';
import { createActions, createStore, NO_EDIT, SPEEDS, type View } from '../../src/video/preview/shell/app';
import { mp4Sound } from '../../src/video/preview/shell/studio/mp4-sound';
import { pieceOf } from '../../src/video/preview/shell/studio/audio-buffers';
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

/**
 * lead: frames of a segment before everything, so that no sound but the music is near the opening. The far effect is more
 * than 20 s after the last frame the tests play to: it is never fetched.
 */
const sounds = (lead = 0): Project => ({
  version: 1, canvas: { width: 180, height: 320, fps: 30 },
  materials: [
    { id: 'music', kind: 'audio', file: 'assets/music.wav' }, { id: 'short', kind: 'audio', file: 'assets/short.wav' },
    { id: 'late', kind: 'audio', file: 'assets/late.wav' }, { id: 'clip', kind: 'video', file: 'assets/clip.mp4' },
    { id: 'quiet', kind: 'video', file: 'assets/quiet.mp4' },
    { id: 'far', kind: 'audio', file: 'assets/far.wav' },
    ...Array.from({ length: 10 }, (_, k) => ({ id: 'fx-' + k, kind: 'audio' as const, file: 'assets/fx-' + k + '.wav' })),
  ],
  segments: [...(lead ? [{ id: 'lead', frames: lead, base: { color: '#101010' } }] : []), ...['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, frames: 90, base: { color: '#203040' } })), { id: 'tail', frames: 750, base: { color: '#203040' } }],
  tracks: [
    { id: 'quiet-use', type: 'video', material: 'quiet', box: [0, 0, 1, 0.5], during: { segment: 'a' }, audio: false },
    { id: 'clip-use', type: 'video', material: 'clip', box: [0, 0.5, 1, 0.5], during: { segment: 'c' } },
    { id: 'bgm', type: 'audio', material: 'music', role: 'music', gain: -6 },
    // 0.25 s of sound placed for 2.8 s (84 frames): it must start once, not again and again while its place lasts.
    { id: 'hit', type: 'audio', material: 'short', role: 'sfx', during: { segment: 'b' }, at: lead + 96 },
    { id: 'late-hit', type: 'audio', material: 'late', role: 'sfx', at: lead + 330 },
    { id: 'far-hit', type: 'audio', material: 'far', role: 'sfx', at: lead + 1150 },
    ...Array.from({ length: 10 }, (_, k) => ({ id: 'fx-' + k, type: 'audio' as const, material: 'fx-' + k, role: 'sfx' as const, at: lead + 400 + 4 * k })),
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
const made = new Map<number, Promise<string>>();
const soundsDir = (lead = 0): Promise<string> => made.get(lead) ?? made.set(lead, (async () => {
  const dir = rt.path.join(rt.cwd, 'lazy-sounds-' + lead); await rt.fs.mkdir(rt.path.join(dir, 'assets'));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'music.wav'), tone(15, 0.2));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'short.wav'), tone(0.25, 0.8));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'late.wav'), tone(0.3, 0.8));
  await rt.fs.writeFile(rt.path.join(dir, 'assets', 'far.wav'), tone(0.35, 0.8));
  for (let k = 0; k < 10; k++) await rt.fs.writeFile(rt.path.join(dir, 'assets', 'fx-' + k + '.wav'), tone(0.2, 0.1 + k / 20));
  for (const name of ['clip', 'quiet'])
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rt.path.join(dir, 'assets', name + '.mp4')]);
  await rt.fs.writeFile(rt.path.join(dir, 'video.json'), JSON.stringify(sounds(lead)));
  return dir;
})()).get(lead)!;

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

describe('the sound of a part of a video file', () => {
  it('names a clip by the seconds it uses and a sound file by itself', () => {
    expect(pieceOf('assets/a.mp4', 1, 3.5)).toEqual({ key: 'assets/a.mp4\n1.00\n3.50', file: 'assets/a.mp4', part: { from: 1, to: 3.5 } });
    expect(pieceOf('assets/a.MOV', 0, 2).part).toEqual({ from: 0, to: 2 });
    expect(pieceOf('assets/a.wav', 1, 3.5)).toEqual({ key: 'assets/a.wav', file: 'assets/a.wav' });
    expect(pieceOf('assets/a.webm', 0, 2)).toEqual({ key: 'assets/a.webm', file: 'assets/a.webm' });
  });
  it.skipIf(!ffmpeg)('reads only the index and the AAC frames of those seconds, wherever the index is, and nothing of a file without AAC', async () => {
    const dir = rt.path.join(rt.cwd, 'part-sound'); await rt.fs.mkdir(dir);
    const make = (name: string, more: string[]): Promise<unknown> => runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=30:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '600k', '-pix_fmt', 'yuv420p', ...more, rt.path.join(dir, name)]);
    await make('end.mp4', ['-c:a', 'aac', '-ar', '44100']);
    await make('front.mp4', ['-c:a', 'aac', '-ar', '48000', '-ac', '2', '-movflags', '+faststart']);
    await make('other.mov', ['-c:a', 'pcm_s16le']);
    const reader = async (name: string) => {
      const bytes = (await rt.fs.readFile(rt.path.join(dir, name))) as Uint8Array;
      const reads: number[] = [];
      return { size: bytes.length, reads, read: async (offset: number, length: number) => { reads.push(length); return bytes.subarray(offset, offset + length); } };
    };
    for (const [name, rate] of [['end.mp4', 44100], ['front.mp4', 48000]] as const) {
      const file = await reader(name);
      const sound = await mp4Sound(file.read, 2, 4);
      expect(sound, name).toBeDefined();
      // From a tenth of a second before the part, on a frame boundary; the file's sound is 8 s long.
      expect(sound!.start).toBeGreaterThan(1.85);
      expect(sound!.start).toBeLessThanOrEqual(1.9 + 1024 / rate);
      expect(sound!.length).toBeGreaterThan(7.9);
      // Every frame begins with an ADTS header that gives its own length; together they are 2.1 s of sound.
      let at = 0, frames = 0;
      while (at < sound!.adts.length) {
        expect(sound!.adts[at]).toBe(0xff); expect(sound!.adts[at + 1]).toBe(0xf1);
        at += ((sound!.adts[at + 3]! & 3) << 11) | (sound!.adts[at + 4]! << 3) | (sound!.adts[at + 5]! >> 5); frames++;
      }
      expect(at).toBe(sound!.adts.length);
      expect(Math.abs(frames - (2.1 * rate) / 1024)).toBeLessThan(3);
      // A fraction of the file was read, in a few requests.
      expect(file.reads.reduce((sum, n) => sum + n, 0)).toBeLessThan(file.size / 2);
      expect(file.reads.length).toBeLessThan(30);
    }
    expect(await mp4Sound((await reader('other.mov')).read, 2, 4)).toBeUndefined();
  });
});

describe('which files the Studio fetches ahead', () => {
  const at = (id: string, start: number, speed?: number) => ({ id, src: 'assets/' + id + '.wav', start, gain: 0, ...(speed ? { speed } : {}) });
  const audio = [at('now', 0), at('soon', 90), at('later', 30 * AHEAD_SECONDS), at('far', 30 * AHEAD_SECONDS + 1), at('fast', 120, 2)];
  it('the sounds that start within 20 s after the playhead, the farthest first; not one that is heard already, far away, at another speed or undecodable', () => {
    expect(aheadOf(audio, 0, 30, 1, () => undefined).map((a) => a.id)).toEqual(['later', 'soon']);
    expect(aheadOf(audio, 100, 30, 1, () => undefined).map((a) => a.id)).toEqual(['far', 'later']);
    expect(aheadOf(audio, 0, 30, 1, (a) => (a.src.includes('soon') ? 'failed' : undefined)).map((a) => a.id)).toEqual(['later']);
    expect(aheadOf(audio, 0, 30, 0.5, () => undefined).map((a) => a.id)).toEqual(['fast']);
  });
});

describe('play, the speeds and the wait for sound', () => {
  const view = (): View => ({ state: { resolved: { frames: 300, canvas: { fps: 30 } } } as unknown as View['state'], frame: 0, playing: false, speed: 1, lang: 'en', pinned: null,
    overlays: { boxes: false, events: false, safe: false }, connected: true, pageError: null, edit: NO_EDIT });
  it('offers 1.5x and 2x besides the slow speeds', () => {
    expect([...SPEEDS]).toEqual([0.25, 0.5, 1, 1.5, 2]);
  });
  it('starts at once when nothing is awaited, waits when the sound has not arrived, and a pause during the wait cancels the start', async () => {
    Object.assign(globalThis, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined });
    let arrive: (() => void) | undefined, gate: Promise<void> | undefined;
    const store = createStore(view()), actions = createActions(store, () => gate);
    actions.togglePlay();
    expect(store.get().playing).toBe(true);
    actions.pause();
    gate = new Promise<void>((done) => { arrive = done; });
    actions.togglePlay();
    expect(store.get()).toMatchObject({ playing: false, waiting: true });
    arrive!(); await gate;
    await Promise.resolve();
    expect(store.get()).toMatchObject({ playing: true, waiting: false });
    actions.pause();
    gate = new Promise<void>((done) => { arrive = done; });
    actions.togglePlay();
    actions.togglePlay();
    expect(store.get()).toMatchObject({ playing: false, waiting: false });
    arrive!(); await gate;
    await Promise.resolve();
    expect(store.get().playing).toBe(false);
  });
});

describe.skipIf(!chrome || !ffmpeg)('the Studio loads media near the playhead', () => {
  it('loads sounds and waveforms only where they are needed, and starts every sound once on its frame', async () => {
    const server = await startPreview(rt, { projectDir: await soundsDir(), edit: true, cloud: false });
    const browser = await chromium.launch({ executablePath: chrome!, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'en-US' });
      const errors: string[] = [], requests: { url: string; type: string; range?: string }[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => requests.push({ url: decodeURIComponent(r.url()), type: r.resourceType(), range: r.headers()['range'] }));
      await thumbnails(page); await page.addInitScript(LISTEN);
      await page.goto(server.url);
      await page.waitForSelector('body[data-ready="1"][data-applied="0"]');
      await page.waitForSelector('#lanes .blk.audio.wave-ready');
      await page.waitForTimeout(1500);
      // At frame 0 the music is heard and asked for first; what starts within 20 s follows, the nearest first
      // (while the music is on its way nothing else downloads); the effect at 38 s is not asked for.
      const opening = await page.evaluate(() => (window as unknown as { __loads: [string, number][] }).__loads);
      const order = [...new Set(opening.map(([f]) => f))];
      expect(order[0]).toBe('assets/music.wav');
      // The next two go together, then the one after them.
      expect(order.slice(1, 3).sort()).toEqual(['assets/clip.mp4', 'assets/short.wav']);
      expect(order[3]).toBe('assets/late.wav');
      expect(opening.every(([, frame]) => frame === 0)).toBe(true);
      expect(opening.some(([f]) => f === 'assets/far.wav')).toBe(false);
      // Waveforms for the bars in view only, each from the server.
      const bars = await page.evaluate(() => {
        const box = document.querySelector('#timeline')!.getBoundingClientRect();
        const all = Array.from(document.querySelectorAll<HTMLElement>('#lanes .blk.audio'));
        const seen = all.filter((b) => { const r = b.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
        return { all: all.length, seen: seen.length, drawn: all.filter((b) => b.classList.contains('wave-ready')).length };
      });
      expect(bars.all).toBe(15);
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
      // The clip's own sound: the 3 s of its video file that the timeline uses, decoded; started where the frame is in it.
      const clip = starts(3, 0.2);
      expect(clip).toHaveLength(1);
      expect(clip[0]![1]).toBeLessThanOrEqual(184);
      expect(Math.abs(clip[0]![2] - (clip[0]![1] - 180) / 30)).toBeLessThan(0.05);
      expect(starts(0.2)).toHaveLength(10);
      const loads = await page.evaluate(() => (window as unknown as { __loads: [string, number][] }).__loads);
      // Every sound file once, each before its sound; the far effect, 23 s after the last frame played, never.
      expect(loads.find(([f]) => f === 'assets/late.wav')?.[1]).toBeLessThan(330);
      expect(loads.some(([f]) => f === 'assets/far.wav')).toBe(false);
      const whole = loads.map(([f]) => f).filter((f) => f !== 'assets/clip.mp4');
      expect(new Set(whole).size).toBe(whole.length);
      // The clip's file was never fetched whole for its sound: the player read spans of it, a few.
      const spans = requests.filter((r) => r.type === 'fetch' && r.url.includes('/project/assets/clip.mp4'));
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.length).toBeLessThan(30);
      expect(spans.every((r) => /^bytes=\d+-\d+$/.test(r.range ?? ''))).toBe(true);
      // Nothing is ever fetched for the clip without sound, and at its own speed no sound needs an audio element.
      expect(loads.some(([f]) => f === 'assets/quiet.mp4')).toBe(false);
      expect(peaks()).not.toContain('assets/quiet.mp4');
      expect(await page.evaluate(() => (window as unknown as { __elements: unknown[] }).__elements.length)).toBe(0);
      expect(errors).toEqual([]);
    } finally { await browser.close(); await server.close(); }
  });

  it('waits on play for a sound that has not arrived and starts it on the frame; at 2x the frames run twice as fast and elements play the sound', async () => {
    const server = await startPreview(rt, { projectDir: await soundsDir(), edit: true, cloud: false });
    const browser = await chromium.launch({ executablePath: chrome!, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'en-US' });
      const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
      // The clip's file, as the player fetches it for its sound, arrives only when the test lets it.
      let arrive = (): void => undefined;
      const held = new Promise<void>((done) => { arrive = done; });
      await page.route('**/project/assets/clip.mp4', async (route) => { if (route.request().resourceType() === 'fetch') await held; await route.continue(); });
      await thumbnails(page); await page.addInitScript(LISTEN);
      await page.goto(server.url);
      await page.waitForSelector('body[data-ready="1"][data-applied="0"]');
      const frame = (): Promise<number> => page.evaluate(() => Number(document.querySelector<HTMLInputElement>('#slider')?.value));
      const jump = async (n: number): Promise<void> => { await page.fill('#jump', String(n)); await page.press('#jump', 'Enter'); };
      // Inside the clip (it starts at frame 180), its sound still on the way: play waits, the frame stays.
      await jump(200);
      await page.locator('#play').click();
      await page.waitForSelector('#play.waiting');
      await page.waitForTimeout(400);
      expect(await frame()).toBe(200);
      arrive();
      await page.waitForFunction(() => Number(document.querySelector<HTMLInputElement>('#slider')?.value) > 215);
      expect(await page.locator('#play.waiting').count()).toBe(0);
      const clip = (await page.evaluate(() => (window as unknown as { __starts: [number, number, number][] }).__starts)).filter(([d]) => Math.abs(d - 3) <= 0.2);
      expect(clip).toHaveLength(1);
      expect(clip[0]![1]).toBeLessThanOrEqual(204);
      expect(Math.abs(clip[0]![2] - (clip[0]![1] - 180) / 30)).toBeLessThan(0.05);
      // 2x: a second and a half of playing covers about 90 frames (45 at 1x), and the music comes from an element.
      await page.keyboard.press('Space');
      expect(await page.locator('#speed option').allTextContents()).toEqual(['0.25x', '0.5x', '1x', '1.5x', '2x']);
      await page.selectOption('#speed', '2');
      await jump(0);
      await page.locator('#play').click();
      await page.waitForFunction(() => Number(document.querySelector<HTMLInputElement>('#slider')?.value) > 0);
      const from = await frame();
      await page.waitForTimeout(1500);
      const covered = (await frame()) - from;
      expect(covered).toBeGreaterThan(70);
      expect(covered).toBeLessThan(110);
      await page.waitForFunction(() => (window as unknown as { __playing: [string, number][] }).__playing.some(([f]) => f === 'assets/music.wav'));
      expect(errors).toEqual([]);
    } finally { await browser.close(); await server.close(); }
  });

  it('without /api/peaks (a host that does not forward it) decodes small sound files in the page, in view only, and never a clip', async () => {
    const server = await startPreview(rt, { projectDir: await soundsDir(700), edit: true, cloud: false });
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
      // A silent 23 s lead keeps every sound far from the opening, so the player fetches the music only.
      // Only files of the bars in view: of the 15 bars, a few.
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
