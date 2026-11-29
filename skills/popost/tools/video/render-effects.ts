// Maintainer tool (not part of the CLI, not shipped in the npm package): renders every entry of the effects catalogue
// next to the original it was ported from, for a review by eye: the same length, size and times on both sides.
//
//   node_modules/.bin/vite-node skills/popost/tools/video/render-effects.ts -- --hyperframes <checkout> --out <dir>
//     [--only name,name] [--jobs 2] [--runtime <hyperframe.runtime.iife.js>] [--no-originals]
//
// For every entry of the catalogue and every skipped registry item (catalogue "skipped"), into <dir>/<status>/<name>/:
//   - ours.mp4: the entry drawn in the renderer as the scene of a later shot (as verify-examples.ts draws it), at 640
//     pixels on the long side in the entry's aspect (the ported composition's own, 16:9 for the Skill's own entries),
//     30 fps, its whole length up to 8 s; H.264, yuv420p, crf 30, no sound;
//   - original.mp4: the HyperFrames page the entry was ported from (and the page of a skipped item), at the same size,
//     length and frame times;
//   - ours-strip.webp, original-strip.webp: 8 frames each at the same 8 times (evenly over the length), 90 px high, in
//     one row;
// and <dir>/effects.json: every entry with its times, files (relative to <dir>), diff and note. diff is the mean
// absolute grey difference of the 8 frame pairs shrunk to 64x36 (0..1): a sort key, not a score, since a picture slot
// of ours shows a drawn stand-in where the original shows its own picture, and ours uses the fonts of the machine.
//
// The original is drawn as HyperFrames' own renderer draws it (packages/producer/src/services/fileServer.ts and
// packages/engine/src/services/frameCapture.ts of the checkout): its page is served with the producer's page scripts
// read from the checkout (the early GSAP stub, the render-capture flag and the virtual-time shim at the start of
// <head>, the HyperFrames runtime before </head>, the bridge before </body>); the clock stands still and every frame is
// window.__hf.seek(t) (the runtime's renderSeek and the shim's seekToTime), then the page's seek completion, then a
// paint. The runtime is the checkout's own, built once:
//   cd <checkout> && bun install && bun run --filter @hyperframes/core build:hyperframes-runtime
// (or esbuild packages/core/src/runtime/entry.ts with the options of packages/core/scripts/build-hyperframes-runtime-
// artifact.ts); --runtime defaults to <checkout>/packages/core/dist/hyperframe.runtime.iife.js. A page that is one
// <template> (a composition meant to be mounted) is drawn inside a host page that mounts it, as the registry's demos
// do. The checkout may be sparse (registry/, packages/producer/src/, and what the runtime build reads); sound and
// footage files need not, and should not, be in it: they are never read, and a page that asks for one gets nothing
// (its note says so). Scripts and fonts the pages load from a public CDN (jsdelivr, cdnjs, Google Fonts) are fetched
// once and kept in <tmp>/popost-render-effects-cdn; nothing else is loaded. A skipped item that needs WebGPU, or whose
// page never becomes ready to seek, has no files and a note.
//
// Run it under the machine's lock for heavy jobs; --jobs pages draw at once (default 2). About two hours for all.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import type { Browser, Route } from 'playwright-core';
import { createDiskRuntime } from '../../src/testing/disk';
import { runFfmpegOk } from '../../src/video/media/ffmpeg';
import { openSession } from '../../src/video/render/session';
import { librariesOf, readCatalogue, readExample, setExample } from '../../src/video/scene/examples';
import { addLibrary } from '../../src/video/scene/library';

const FPS = 30, LONG = 640, MOST_SECONDS = 8, STRIP = 8, STRIP_HEIGHT = 90, BATCH = 8, LEAD = 6;
/** The grey size the diff is measured at. */
const GREY: [number, number] = [64, 36];
const ORIGIN = 'http://hyperframes.invalid';
/** Hosts the registry pages load scripts and fonts from; anything else stays unloaded. */
const CDN = new Set(['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'www.gstatic.com']);
/** Sound and footage: never read, never fetched. */
const MEDIA = /\.(?:mp3|wav|ogg|oga|m4a|aac|flac|opus|mp4|webm|mov|m4v|mkv)(?:[?#]|$)/i;
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.hdr': 'application/octet-stream', '.bin': 'application/octet-stream', '.txt': 'text/plain' };

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const checkout = arg('--hyperframes');
const outDir = path.resolve(arg('--out') ?? 'effects-review');
const jobs = Math.max(1, Number(arg('--jobs') ?? 2));
const only = arg('--only')?.split(',');
const withOriginals = !process.argv.includes('--no-originals');
if (withOriginals && !checkout) throw new Error('--hyperframes <checkout> is required (or --no-originals)');

type Status = 'ported' | 'own' | 'unported';
type Kind = 'ours' | 'original' | 'oursStrip' | 'originalStrip';
interface Item {
  name: string; status: Status; class: string; about: string | null; reason: string | null; seconds: number;
  /** The composition's own size: the canvas is this aspect at 1280 on the long side, drawn at half size. */
  size: [number, number]; cues: { at: number; cue: string }[];
  /** registry/<kind>/<name>, when there is an original. */
  source?: string;
  frames: number; strip: number[]; files: Partial<Record<Kind, string>>; grey: Partial<Record<'ours' | 'original', Buffer[]>>; notes: string[];
}

const rt = await createDiskRuntime();
const cat = await readCatalogue(rt);
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const aspectOf = ([w, h]: [number, number]): string => w / gcd(w, h) + ':' + h / gcd(w, h);
/** The drawn size: LONG on the long side, even numbers. */
const drawnOf = ([w, h]: [number, number]): [number, number] => { const k = LONG / Math.max(w, h); return [2 * Math.round((w * k) / 2), 2 * Math.round((h * k) / 2)]; };
const framesOf = (seconds: number): number => Math.max(30, Math.round(Math.min(MOST_SECONDS, seconds || 3) * FPS));
const stripOf = (n: number): number[] => Array.from({ length: STRIP }, (_v, i) => Math.min(n - 1, Math.round(((i + 0.5) * n) / STRIP)));
const relDir = (it: Item): string => it.status + '/' + it.name;
const pageOf = (source: string): string | undefined => {
  const name = path.basename(source);
  return ['demo.html', name + '.html', 'index.html'].map((f) => source + '/' + f).find((f) => existsSync(path.join(checkout ?? '', f)));
};

// ---------------------------------------------------------------------------------------------------------------------
// The items, in the order of the review page: ported, own, unported; each by class, then name.
// ---------------------------------------------------------------------------------------------------------------------
const items: Item[] = [];
for (const e of cat.entries) {
  const html = (await readExample(rt, e.name)).html;
  const native = /var W = (\d+), H = (\d+)/.exec(html);
  const it: Item = { name: e.name, status: e.source ? 'ported' : 'own', class: e.class, about: e.about || null, reason: null, seconds: e.seconds, size: native ? [Number(native[1]), Number(native[2])] : [1280, 720], cues: e.cues.map((c) => ({ at: c.at, cue: c.cue })), frames: framesOf(e.seconds), strip: [], files: {}, grey: {}, notes: [] };
  if (e.source) it.source = 'registry/' + e.source.replace(/^hyperframes:/, '');
  items.push(it);
}
for (const s of cat.skipped ?? []) {
  const source = 'registry/' + s.source.replace(/^hyperframes:/, '');
  const it: Item = { name: s.name, status: 'unported', class: s.class, about: null, reason: s.reason, seconds: 0, size: [1920, 1080], cues: [], source, frames: 0, strip: [], files: {}, grey: {}, notes: [] };
  if (checkout) {
    const meta = JSON.parse(await readFile(path.join(checkout, source, 'registry-item.json'), 'utf8').catch(() => '{}')) as { duration?: number; dimensions?: { width?: number; height?: number } };
    const page = pageOf(source), html = page ? await readFile(path.join(checkout, page), 'utf8') : '';
    it.size = [Number(/data-width=["'](\d+)/.exec(html)?.[1] ?? meta.dimensions?.width ?? 1920), Number(/data-height=["'](\d+)/.exec(html)?.[1] ?? meta.dimensions?.height ?? 1080)];
    it.seconds = Number(meta.duration) || Number(/data-duration=["']([\d.]+)/.exec(html)?.[1]) || 0;
  }
  items.push(it);
}
const ORDER: Status[] = ['ported', 'own', 'unported'];
items.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.class.localeCompare(b.class) || a.name.localeCompare(b.name));
const chosen = items.filter((it) => !only || only.includes(it.name));
for (const it of chosen) if (it.frames) it.strip = stripOf(it.frames);

// ---------------------------------------------------------------------------------------------------------------------
// Frames to files: a video, a strip, and the grey frames of the diff.
// ---------------------------------------------------------------------------------------------------------------------
const framePath = (dir: string, f: number): string => path.join(dir, 'f' + String(f).padStart(5, '0') + '.png');
/** Encodes the frames of dir into <name>.mp4 and <name>-strip.webp of the item, and keeps the strip's grey frames. */
const finish = async (it: Item, side: 'ours' | 'original', dir: string, n: number): Promise<void> => {
  const into = path.join(outDir, relDir(it));
  await mkdir(into, { recursive: true });
  await runFfmpegOk(rt, ['-loglevel', 'error', '-y', '-framerate', String(FPS), '-start_number', '0', '-i', path.join(dir, 'f%05d.png'), '-frames:v', String(n), '-c:v', 'libx264', '-preset', 'medium', '-crf', '30', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', path.join(into, side + '.mp4')]);
  const inputs = it.strip.flatMap((f) => ['-i', framePath(dir, f)]);
  const chain = it.strip.map((_f, i) => '[' + i + ':v]scale=-2:' + STRIP_HEIGHT + ':flags=area[s' + i + ']').join(';') + ';' + it.strip.map((_f, i) => '[s' + i + ']').join('') + 'hstack=inputs=' + STRIP + '[out]';
  await runFfmpegOk(rt, ['-loglevel', 'error', '-y', ...inputs, '-filter_complex', chain, '-map', '[out]', '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80', path.join(into, side + '-strip.webp')]);
  const grey: Buffer[] = [];
  for (const f of it.strip) grey.push((await runFfmpegOk(rt, ['-loglevel', 'error', '-i', framePath(dir, f), '-vf', 'scale=' + GREY.join(':') + ':flags=area,format=gray', '-f', 'rawvideo', '-'])).stdout as Buffer);
  it.grey[side] = grey;
  it.files[side] = relDir(it) + '/' + side + '.mp4';
  it.files[side === 'ours' ? 'oursStrip' : 'originalStrip'] = relDir(it) + '/' + side + '-strip.webp';
};
const diffOf = (it: Item): number | null => {
  const a = it.grey.ours, b = it.grey.original;
  if (!a || !b) return null;
  let sum = 0, count = 0;
  for (const [i, x] of a.entries()) { const y = b[i] as Buffer; for (let k = 0; k < Math.min(x.length, y.length); k++) { sum += Math.abs((x[k] as number) - (y[k] as number)); count++; } }
  return count ? Math.round((sum / count / 255) * 10000) / 10000 : null;
};

// ---------------------------------------------------------------------------------------------------------------------
// Ours: entries of one canvas size as the scenes of one scratch project, after a black lead (verify-examples.ts).
// ---------------------------------------------------------------------------------------------------------------------
const drawOurs = async (batch: Item[], k: number): Promise<void> => {
  const canvas = drawnOf(batch[0]?.size ?? [1280, 720]).map((v) => v * 2) as [number, number];
  const dir = rt.path.join(rt.dir, 'ours-' + k);
  await rt.fs.mkdir(rt.path.join(dir, 'scenes'));
  const libs = new Set<string>();
  const segs: { id: string; frames: number; base: { scene: string } | { color: string } }[] = [{ id: 'lead', frames: LEAD, base: { color: '#000000' } }];
  for (const it of batch) {
    const html = setExample(await readExample(rt, it.name), [], canvas).html;
    librariesOf(html).forEach((l) => libs.add(l));
    await rt.fs.writeFile(rt.path.join(dir, 'scenes', it.name + '.html'), html);
    segs.push({ id: it.name, frames: it.frames, base: { scene: 'scenes/' + it.name + '.html' } });
  }
  for (const l of libs) await addLibrary(rt, dir, l);
  await rt.fs.writeFile(rt.path.join(dir, 'video.json'), JSON.stringify({ version: 1, canvas: { width: canvas[0], height: canvas[1], fps: FPS }, materials: [], segments: segs, tracks: [] }));
  try {
    const session = await openSession(rt, dir, { scale: 0.5 });
    try {
      let start = LEAD;
      for (const it of batch) {
        const frames = rt.path.join(dir, 'f-' + it.name);
        await rt.fs.mkdir(frames);
        const before = session.errors().length;
        for (let f = 0; f < it.frames; f++) await writeFile(framePath(frames, f), await session.frame(start + f, 'png'));
        const errs = [...new Set(session.errors().slice(before))];
        if (errs.length) it.notes.push('ours: ' + errs[0]?.slice(0, 140));
        await finish(it, 'ours', frames, it.frames);
        await rt.fs.rm(frames);
        start += it.frames;
      }
    } finally { await session.close(); }
  } catch (e) {
    for (const it of batch) if (!it.files.ours) it.notes.push('ours: ' + String((e as Error).message).split('\n')[0]?.slice(0, 160));
  }
  await rt.fs.rm(dir);
};

// ---------------------------------------------------------------------------------------------------------------------
// Originals: the producer's page scripts, read from the checkout.
// ---------------------------------------------------------------------------------------------------------------------
const pageScripts = async (): Promise<{ head: string[]; runtime: string; body: string[] }> => {
  const server = await readFile(path.join(checkout as string, 'packages/producer/src/services/fileServer.ts'), 'utf8');
  const shim = /const VIRTUAL_TIME_SHIM = String\.raw`([\s\S]*?\n\}\)\(\);)`;/.exec(server)?.[1];
  const bridge = /const HF_BRIDGE_SCRIPT = `([\s\S]*?\n\}\)\(\);)`;/.exec(server)?.[1];
  const capture = /RENDER_CAPTURE_MODE_SHIM = "([^"]+)"/.exec(server)?.[1];
  const stubFile = await readFile(path.join(checkout as string, 'packages/producer/src/generated/hf-early-stub-inline.ts'), 'utf8');
  const literal = /=\s*\n?\s*('(?:[^'\\]|\\.)*');/.exec(stubFile)?.[1];
  // A string literal of the checkout, read in an empty context (no globals): only its value comes out.
  const stub = literal ? (vm.runInNewContext(literal, Object.create(null) as object, { timeout: 1000 }) as unknown) : undefined;
  const runtimeFile = arg('--runtime') ?? path.join(checkout as string, 'packages/core/dist/hyperframe.runtime.iife.js');
  if (!shim || !bridge || !capture || typeof stub !== 'string' || /\$\{/.test(shim + bridge)) throw new Error('The page scripts of ' + checkout + ' are not where this tool reads them (packages/producer/src/services/fileServer.ts)');
  if (!existsSync(runtimeFile)) throw new Error('No HyperFrames runtime at ' + runtimeFile + ': build it in the checkout (see the header), or pass --runtime');
  return { head: [stub, capture, shim], runtime: await readFile(runtimeFile, 'utf8'), body: [bridge] };
};
const tags = (scripts: string[]): string => scripts.map((s) => '<script>' + s.replace(/<\/script/gi, '<\\/script') + '</script>').join('\n');
/** The producer's order: runtime before </head>, bridge before </body>, then the page scripts at the start of <head>. */
const inject = (html: string, s: { head: string[]; runtime: string; body: string[] }): string => {
  let out = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, () => tags([s.runtime]) + '\n</head>') : tags([s.runtime]) + '\n' + html;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, () => tags(s.body) + '\n</body>') : out + '\n' + tags(s.body);
  const head = /<head\b[^>]*>/i.exec(out);
  return head ? out.slice(0, head.index + head[0].length) + '\n' + tags(s.head) + out.slice(head.index + head[0].length) : tags(s.head) + '\n' + out;
};

const cdnDir = path.join(tmpdir(), 'popost-render-effects-cdn');
/** A CDN file, fetched once and kept: { type, body }. */
const fromCdn = async (url: string): Promise<{ type: string; body: Buffer }> => {
  const key = path.join(cdnDir, createHash('sha256').update(url).digest('hex').slice(0, 32));
  if (existsSync(key + '.body')) return { type: await readFile(key + '.type', 'utf8'), body: await readFile(key + '.body') };
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const body = Buffer.from(await r.arrayBuffer()), type = r.headers.get('content-type') ?? 'application/octet-stream';
      await mkdir(cdnDir, { recursive: true });
      await writeFile(key + '.type', type);
      await writeFile(key + '.body', body);
      return { type, body };
    } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error(String(last));
};

/** Serves the registry from the checkout, CDN files from the cache, and nothing else; problems go into notes. */
/**
 * A page whose body is one <template> is a composition meant to be mounted: HyperFrames renders it inside the page that
 * mounts it (core/src/compiler/htmlBundler.ts, readMountedSceneShell). Such an item gets a host page like the
 * registry's own demos: a root that mounts the file with data-composition-src for its whole length.
 */
const mountingHost = (page: string, html: string, size: [number, number]): string | undefined => {
  if (!/<body\b[^>]*>\s*<template\b[^>]*>[\s\S]*<\/template>\s*<\/body>/i.test(html)) return undefined;
  const inner = /<template\b[^>]*>([\s\S]*)<\/template>/i.exec(html)?.[1] ?? '';
  const id = /data-composition-id=["']([^"']+)/.exec(inner)?.[1] ?? path.basename(path.dirname(page));
  const d = /data-composition-duration=["']([\d.]+)/.exec(html)?.[1] ?? /data-duration=["']([\d.]+)/.exec(inner)?.[1] ?? '5';
  const box = 'data-start="0" data-duration="' + d + '" data-width="' + size[0] + '" data-height="' + size[1] + '"';
  return '<!doctype html>\n<html><head><meta charset="utf-8"><style>html, body { margin: 0; width: ' + size[0] + 'px; height: ' + size[1] + 'px; overflow: hidden; }</style></head>\n<body>\n'
    + '<div id="popost-host" data-composition-id="popost-host" ' + box + '>\n<div data-composition-id="' + id + '" data-composition-src="./' + path.basename(page) + '" ' + box + '></div>\n</div>\n'
    + '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>\n'
    + '<script>window.__timelines = window.__timelines || {}; window.__timelines["popost-host"] = gsap.timeline({ paused: true });</script>\n</body></html>';
};

const serveOriginal = (s: Awaited<ReturnType<typeof pageScripts>>, main: string, host: string | undefined, notes: Set<string>) => async (route: Route): Promise<void> => {
  const url = new URL(route.request().url());
  if (host !== undefined && url.pathname === '/' + main) return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: inject(host, s) });
  if (MEDIA.test(url.pathname)) { notes.add('sound and footage are not fetched (' + path.basename(url.pathname) + ')'); return route.abort('blockedbyclient'); }
  if (url.protocol === 'https:' && CDN.has(url.hostname)) {
    try {
      const got = await fromCdn(url.href);
      return await route.fulfill({ status: 200, contentType: got.type, body: got.body, headers: { 'access-control-allow-origin': '*' } });
    } catch (e) { notes.add('could not fetch ' + url.hostname + url.pathname.slice(0, 60) + ': ' + (e as Error).message); return route.abort('failed'); }
  }
  if (url.origin !== ORIGIN) { notes.add('not loaded: ' + url.hostname); return route.abort('blockedbyclient'); }
  const root = path.resolve(checkout as string, 'registry');
  const file = path.resolve(checkout as string, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
  if (!file.startsWith(root + path.sep) || !existsSync(file)) { notes.add('missing: ' + path.basename(url.pathname)); return route.fulfill({ status: 404, body: 'not found' }); }
  const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  if (!type.startsWith('text/html')) return route.fulfill({ status: 200, contentType: type, body: await readFile(file) });
  // Another page of the item (a composition the runtime mounts) is data to the runtime, served as it is.
  if (url.pathname !== '/' + main) return route.fulfill({ status: 200, contentType: type, body: await readFile(file) });
  return route.fulfill({ status: 200, contentType: type, body: inject(await readFile(file, 'utf8'), s) });
};

type HfWindow = { __hf?: { seek?: (t: number) => void; duration?: number }; __hfWaitForSeekCompletion?: () => Promise<void>; __HF_VIRTUAL_TIME__?: { originalRequestAnimationFrame?: (cb: () => void) => number } };

/** Draws the original page of an item: every frame at f / FPS, the same frames as ours. */
const drawOriginal = async (browser: Browser, s: Awaited<ReturnType<typeof pageScripts>>, it: Item): Promise<void> => {
  const page0 = it.source ? pageOf(it.source) : undefined;
  if (!page0) { it.notes.push('original: the registry item has no page'); return; }
  const html = await readFile(path.join(checkout as string, page0), 'utf8');
  if (/data-shader=|shaders\.iife\.js|navigator\.gpu/i.test(html)) { it.notes.push('original not drawn: it needs WebGPU, which the headless browser does not have'); return; }
  const [w, h] = it.size, drawn = drawnOf(it.size);
  const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: drawn[0] / w });
  const notes = new Set<string>(), errors: string[] = [];
  const frames = path.join(rt.dir, 'o-' + it.status + '-' + it.name);
  try {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(String(e.message).split('\n')[0] ?? ''));
    const host = mountingHost(page0, html, it.size), main = host ? path.dirname(page0) + '/popost-host.html' : page0;
    await page.route('**/*', serveOriginal(s, main, host, notes));
    await page.goto(ORIGIN + '/' + main, { waitUntil: 'load', timeout: 60000 });
    const ready = await page.waitForFunction(() => { const hf = (window as unknown as HfWindow).__hf; return !!(hf && typeof hf.seek === 'function' && (hf.duration ?? 0) > 0); }, undefined, { timeout: 30000, polling: 100 }).then(() => true, () => false);
    if (!ready) { it.notes.push('original not drawn: its page never became ready to seek' + (errors[0] ? ' (' + errors[0].slice(0, 120) + ')' : notes.size ? ' (' + [...notes][0] + ')' : '')); return; }
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (it.status === 'unported') {
      it.seconds = r3(await page.evaluate(() => (window as unknown as HfWindow).__hf?.duration ?? 0));
      it.frames = framesOf(it.seconds);
      it.strip = stripOf(it.frames);
    }
    const cdp = await context.newCDPSession(page);
    await mkdir(frames, { recursive: true });
    for (let f = 0; f < it.frames; f++) {
      await page.evaluate(async (t) => {
        const win = window as unknown as HfWindow;
        win.__hf?.seek?.(t);
        await win.__hfWaitForSeekCompletion?.();
        await Promise.all(Array.from(document.images).map((img) => (img.complete ? undefined : img.decode().catch(() => undefined))));
        const raf = win.__HF_VIRTUAL_TIME__?.originalRequestAnimationFrame ?? requestAnimationFrame.bind(window);
        await new Promise<void>((resolve) => raf(() => raf(() => resolve())));
      }, f / FPS);
      const shot = (await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })) as { data: string };
      await writeFile(framePath(frames, f), Buffer.from(shot.data, 'base64'));
    }
    if (errors.length) notes.add('its script threw: ' + errors[0]?.slice(0, 120));
    await finish(it, 'original', frames, it.frames);
  } catch (e) {
    it.notes.push('original: ' + String((e as Error).message).split('\n')[0]?.slice(0, 160));
  } finally {
    await context.close().catch(() => undefined);
    await rm(frames, { recursive: true, force: true });
    if (notes.size) it.notes.push('original: ' + [...notes].slice(0, 3).join('; '));
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------------------------------------------------
const pool = async <T>(list: T[], n: number, work: (x: T, i: number) => Promise<void>): Promise<void> => {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { for (let i = next++; i < list.length; i = next++) await work(list[i] as T, i); }));
};
await mkdir(outDir, { recursive: true });
const done = { ours: 0, originals: 0 };
const ours = chosen.filter((it) => it.status !== 'unported');
const batches: Item[][] = [];
for (const size of [...new Set(ours.map((it) => drawnOf(it.size).join('x')))]) {
  const same = ours.filter((it) => drawnOf(it.size).join('x') === size);
  for (let b = 0; b < same.length; b += BATCH) batches.push(same.slice(b, b + BATCH));
}
await pool(batches, jobs, async (batch, k) => {
  const t0 = Date.now();
  await drawOurs(batch, k);
  done.ours += batch.length;
  process.stderr.write('ours ' + done.ours + '/' + ours.length + ' ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s\n');
});
if (withOriginals) {
  const scripts = await pageScripts();
  // The frame profile: no host name resolves, so the pages load only what the route above serves.
  const browser = await rt.launchBrowser('frames');
  try {
    const originals = chosen.filter((it) => it.source);
    await pool(originals, jobs, async (it) => {
      const t0 = Date.now();
      await drawOriginal(browser, scripts, it);
      done.originals++;
      process.stderr.write('originals ' + done.originals + '/' + originals.length + ' ' + it.name + ' ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s\n');
    });
  } finally { await browser.close(); }
}

const manifest = {
  version: 1, renderedAt: new Date().toISOString(), skillCommit: execFileSync('git', ['-C', rt.skillRoot, 'rev-parse', '--short=7', 'HEAD']).toString().trim(), sourceCommit: (cat.source?.commit ?? '').slice(0, 8), fps: FPS,
  entries: chosen.map((it) => ({
    name: it.name, class: it.class, status: it.status, about: it.about, reason: it.reason, seconds: it.seconds, aspect: aspectOf(it.size), cues: it.cues,
    stripTimes: it.strip.map((f) => r3(f / FPS)), files: it.files, diff: diffOf(it), note: it.notes.length ? it.notes.join(' | ') : null,
  })),
};
await writeFile(path.join(outDir, 'effects.json'), JSON.stringify(manifest, null, 1) + '\n');
const count = (k: Kind, st?: Status): number => manifest.entries.filter((e) => e.files[k] && (!st || e.status === st)).length;
console.log(JSON.stringify({ entries: manifest.entries.length, ours: count('ours'), originals: count('original', 'ported'), unportedOriginals: count('original', 'unported'), notes: manifest.entries.filter((e) => e.note).length }));
await rt.cleanup();
