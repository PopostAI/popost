/**
 * Everything a video project keeps that can be made again, and how it is bounded:
 *   .cache/video/<key>/            frames of the clips (cache/frames.ts): pruned by every build, dropped after a render
 *   .cache/render-chunks/<set>/    the shots of the last render with each setting (render/chunked.ts prunes inside a
 *                                  set); a set no render used for a day is removed here
 *   .studio/drafts/<hash>/         the media of a draft made for a desktop editor: removed by `popost video clean`
 *   .cache/peaks/<hash>.json       the Studio's waveform of a sound file (preview/peaks.ts): a few kB each, kept
 * ageProjectCaches is what every command that works in a project runs; cleanProject is `popost video clean`.
 */
import type { Runtime } from '../../runtime';
import { CHUNK_DIR } from '../render/chunks';
import { CACHE_MAX_AGE_MS, FOOTAGE_CACHE, isPlainInside, listFrameDirs, sweepFrames, USED_MARK } from './frames';
import { HOLD_TTL_MS, HOLDS_DIR, liveHolds } from './holds';

const SET_NAME = /^[0-9a-f]{16}$/;
const CHUNK_NAME = /^[0-9a-f]{64}\.mp4(\.partial\.mp4)?$/;
const DRAFTS = '.studio/drafts';
const PROJECT_FILE = 'video.json';

/** Records that a render used the chunk set now. */
export const markSetUsed = (rt: Runtime, dir: string): Promise<void> =>
  rt.fs.writeFile(rt.path.join(dir, USED_MARK), JSON.stringify({ used: rt.now().getTime() }) + '\n');

export interface Kept { dirs: number; bytes: number }

interface Found { name: string; bytes: number; used: number }

/** The size of everything below dir, and the newest date in it. */
const measure = async (rt: Runtime, dir: string): Promise<{ bytes: number; newest: number }> => {
  let bytes = 0;
  let newest = (await rt.fs.stat(dir))?.mtimeMs ?? 0;
  for (const name of await rt.fs.readdir(dir).catch(() => [] as string[])) {
    const file = rt.path.join(dir, name);
    const info = await rt.fs.stat(file);
    if (!info) continue;
    const below = info.isDirectory ? await measure(rt, file) : { bytes: info.size, newest: info.mtimeMs };
    bytes += below.bytes;
    newest = Math.max(newest, below.newest);
  }
  return { bytes, newest };
};

/** The chunk sets that are ours: a key for a name, no link on the way, nothing in them but chunks. */
const chunkSets = async (rt: Runtime, root: string): Promise<Found[]> => {
  const base = rt.path.join(root, CHUNK_DIR);
  const found: Found[] = [];
  for (const name of (await rt.fs.readdir(base).catch(() => [] as string[])).filter((n) => SET_NAME.test(n))) {
    const dir = rt.path.join(base, name);
    if (!(await rt.fs.stat(dir))?.isDirectory || !(await isPlainInside(rt, root, dir))) continue;
    const names = await rt.fs.readdir(dir).catch(() => undefined);
    if (!names || names.some((n) => n !== USED_MARK && !CHUNK_NAME.test(n))) continue;
    const mark = await rt.fs.readText(rt.path.join(dir, USED_MARK)).then((t) => (JSON.parse(t) as { used?: unknown }).used, () => undefined);
    const m = await measure(rt, dir);
    found.push({ name, bytes: m.bytes, used: typeof mark === 'number' ? mark : m.newest });
  }
  return found;
};

/** The folders of drafts made for a desktop editor (draft/export.ts): named by a hash, last written at `used`. */
const drafts = async (rt: Runtime, root: string): Promise<Found[]> => {
  const base = rt.path.join(root, DRAFTS);
  const found: Found[] = [];
  for (const name of (await rt.fs.readdir(base).catch(() => [] as string[])).filter((n) => SET_NAME.test(n))) {
    const dir = rt.path.join(base, name);
    if (!(await rt.fs.stat(dir))?.isDirectory || !(await isPlainInside(rt, root, dir))) continue;
    const m = await measure(rt, dir);
    found.push({ name, bytes: m.bytes, used: m.newest });
  }
  return found;
};

const sum = (list: readonly { bytes: number }[]): Kept => ({ dirs: list.length, bytes: list.reduce((n, x) => n + x.bytes, 0) });

export interface CacheSizes { bytes: number; frames: Kept; chunks: Kept; drafts: Kept }

/** What the project's caches take on the disk. root: the project directory, absolute. */
export const cacheSizes = async (rt: Runtime, root: string): Promise<CacheSizes> => {
  const [frames, chunks, made] = [sum(await listFrameDirs(rt, root)), sum(await chunkSets(rt, root)), sum(await drafts(rt, root))];
  return { bytes: frames.bytes + chunks.bytes + made.bytes, frames, chunks, drafts: made };
};

/**
 * What every command that works in a project does on its way out: the frame directories no build used for a day and
 * the chunk sets no render used for a day are removed. Cheap (a few directory listings, no picture is measured) and
 * never a failure of the command. root: the project directory, absolute.
 */
export const ageProjectCaches = async (rt: Runtime, root: string): Promise<void> => {
  try {
    const now = rt.now().getTime();
    if (await rt.fs.stat(rt.path.join(root, FOOTAGE_CACHE))) await sweepFrames(rt, root, { started: now, capBytes: Infinity });
    if (!(await rt.fs.stat(rt.path.join(root, CHUNK_DIR)))) return;
    for (const set of await chunkSets(rt, root)) if (set.used < now - CACHE_MAX_AGE_MS) await rt.fs.rm(rt.path.join(root, CHUNK_DIR, set.name));
  } catch {
    // The caches are an optimisation: a directory that cannot be read or removed is left for the next run.
  }
};

export interface Cleaned {
  project: string;
  freedBytes: number;
  frames: Kept;
  chunks: Kept;
  drafts: Kept;
  /** What was left in place, and why. */
  kept?: string[];
}

const removeEmpty = async (rt: Runtime, dir: string): Promise<void> => {
  const names = await rt.fs.readdir(dir).catch(() => undefined);
  if (names && names.length === 0) await rt.fs.rm(dir);
};

/**
 * Removes the project's caches: the frame directories, the chunk sets and the draft folders, each only where it is
 * ours by name and content and no link leads to it. What a running preview or render shows stays, and so does anything
 * written in the last two minutes (a run in progress). Nothing else of the project is touched.
 */
export const cleanProject = async (rt: Runtime, root: string, o: { dryRun?: boolean } = {}): Promise<Cleaned> => {
  const now = rt.now().getTime();
  const kept: string[] = [];
  const holds = await liveHolds(rt, root, now);
  const all = await listFrameDirs(rt, root);
  // started in the future of every directory: nothing counts as another run's, the holds alone decide.
  const frames = await sweepFrames(rt, root, { started: Infinity, drop: true, capBytes: Infinity, ...(o.dryRun ? { dryRun: true } : {}) });
  if (frames.removed.length < all.length) kept.push(FOOTAGE_CACHE + ': ' + (all.length - frames.removed.length) + ' in use by a running ' + (holds.kinds.includes('preview') ? 'preview' : 'render'));
  const busy = (f: Found): boolean => holds.kinds.length > 0 || holds.unknown || f.used > now - HOLD_TTL_MS;
  const take = async (found: Found[], rel: string): Promise<Found[]> => {
    const free = found.filter((f) => !busy(f));
    if (free.length < found.length) kept.push(rel + ': ' + (found.length - free.length) + ' in use or just written');
    if (!o.dryRun) for (const f of free) await rt.fs.rm(rt.path.join(root, rel, f.name));
    return free;
  };
  const chunks = await take(await chunkSets(rt, root), CHUNK_DIR);
  const made = await take(await drafts(rt, root), DRAFTS);
  if (!o.dryRun) {
    for (const rel of [FOOTAGE_CACHE + '/' + HOLDS_DIR, FOOTAGE_CACHE, CHUNK_DIR, '.cache', DRAFTS]) if (await isPlainInside(rt, root, rt.path.join(root, rel))) await removeEmpty(rt, rt.path.join(root, rel));
  }
  const counts = { frames: sum(frames.removed), chunks: sum(chunks), drafts: sum(made) };
  return { project: root, freedBytes: counts.frames.bytes + counts.chunks.bytes + counts.drafts.bytes, ...counts, ...(kept.length ? { kept } : {}) };
};

/** How deep `clean --all` looks below the directory it is given, and how many directories it opens at most. */
export const WALK_DEPTH = 6;
export const WALK_LIMIT = 20_000;
const SKIPPED = new Set(['node_modules', '.git']);

/**
 * The video projects (directories with a video.json) at and below dir. A project is not looked into, links are not
 * followed, node_modules and .git are passed over. truncated: the walk stopped at WALK_LIMIT directories.
 */
export const findProjects = async (rt: Runtime, dir: string): Promise<{ projects: string[]; truncated: boolean }> => {
  const projects: string[] = [];
  let opened = 0;
  const walk = async (at: string, depth: number): Promise<void> => {
    if (opened >= WALK_LIMIT) return;
    opened++;
    const names = await rt.fs.readdir(at).catch(() => [] as string[]);
    if (names.includes(PROJECT_FILE) && (await rt.fs.stat(rt.path.join(at, PROJECT_FILE)))?.isFile) return void projects.push(at);
    if (depth >= WALK_DEPTH) return;
    for (const name of names.filter((n) => !SKIPPED.has(n))) {
      const child = rt.path.join(at, name);
      if ((await rt.fs.stat(child))?.isDirectory && (await isPlainInside(rt, at, child))) await walk(child, depth + 1);
    }
  };
  await walk(dir, 0);
  return { projects, truncated: opened >= WALK_LIMIT };
};
