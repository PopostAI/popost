/**
 * The lifetime of the frame cache (<project>/.cache/video/<key>/, written by compile/footage.ts). Everything in it can
 * be extracted again from the project's clips, so it is kept only while it saves work:
 *   - a build removes the directories of clips the project no longer has (another file, size or date), the ones no
 *     build used for a day, and, above the size cap, the least recently used ones this build does not show;
 *   - a whole render removes what it extracted once the MP4 is written;
 *   - nothing is removed that a running preview or render shows (holds.ts), that another run wrote after this one
 *     started, that lies behind a link, or that holds anything but frame pictures.
 * Each directory carries a mark (.used): the clip it was extracted from and when a build last used it. The time is
 * the mark's content, not the file's date, so it reads the same on every file system.
 */
import type { Runtime } from '../../runtime';
import { mapLimit } from '../host';
import { FRAME_DIGITS } from '../timeline/footage';
import { HOLDS_DIR, liveHolds } from './holds';

/** Where frame pictures go, relative to the project directory. */
export const FOOTAGE_CACHE = '.cache/video';
export const USED_MARK = '.used';
/** The size cap of one project's frame cache, in MB; POPOST_VIDEO_CACHE_MAX_MB overrides it. */
export const CACHE_MAX_MB = 2048;
/** A directory no build used for this long is removed by any command that works in the project. */
export const CACHE_MAX_AGE_MS = 24 * 3600 * 1000;

const KEY_NAME = /^[0-9a-f]{16}$/;
const FRAME_NAME = new RegExp('^\\d{' + FRAME_DIGITS + '}\\.png$');
/** A directory extractFrames writes into before it moves the pictures into place; one left behind is from a stopped run. */
const TEMP_NAME = /^\.extract-[0-9a-f-]{36}$/;

export const capBytes = (rt: Runtime): number => {
  const asked = Number(rt.env.POPOST_VIDEO_CACHE_MAX_MB);
  return (Number.isFinite(asked) && asked > 0 ? asked : CACHE_MAX_MB) * 1024 * 1024;
};

/** One directory of the cache that is ours to remove. */
export interface FrameDir {
  key: string;
  /** The size of its pictures; 0 when it was not measured. */
  bytes: number;
  /** When a build last used it (ms): the mark's time, or the directory's date for one written before marks. */
  used: number;
  /** The clip it holds frames of (sourceId); absent for a directory without a mark. */
  source?: string;
}

/**
 * True when dir is the directory its path says: no part of the way from the project to it is a link. A file system
 * without realpath has no links.
 */
export const isPlainInside = async (rt: Runtime, root: string, dir: string): Promise<boolean> => {
  const realpath = rt.fs.realpath?.bind(rt.fs);
  if (!realpath) return true;
  try {
    return (await realpath(dir)) === rt.path.join(await realpath(root), rt.path.relative(root, dir));
  } catch {
    return false;
  }
};

const readMark = async (rt: Runtime, dir: string): Promise<{ used?: number; source?: string }> => {
  try {
    const mark = JSON.parse(await rt.fs.readText(rt.path.join(dir, USED_MARK))) as { used?: unknown; source?: unknown };
    return { ...(typeof mark.used === 'number' ? { used: mark.used } : {}), ...(typeof mark.source === 'string' ? { source: mark.source } : {}) };
  } catch {
    return {};
  }
};

/** Records that a build uses the directory now. source: the clip (sourceId). */
export const markUsed = (rt: Runtime, dir: string, source: string, now: number): Promise<void> =>
  rt.fs.writeFile(rt.path.join(dir, USED_MARK), JSON.stringify({ source, used: now }) + '\n');

/** The directory as one of ours, or undefined: a name that is not a key, a link, or anything in it but frame pictures. */
const readDir = async (rt: Runtime, root: string, key: string, measure: boolean): Promise<FrameDir | undefined> => {
  if (!KEY_NAME.test(key)) return undefined;
  const dir = rt.path.join(root, FOOTAGE_CACHE, key);
  const info = await rt.fs.stat(dir);
  if (!info?.isDirectory || !(await isPlainInside(rt, root, dir))) return undefined;
  const names = await rt.fs.readdir(dir).catch(() => undefined);
  if (!names || names.some((n) => n !== USED_MARK && !FRAME_NAME.test(n) && !TEMP_NAME.test(n))) return undefined;
  // An extraction in progress writes into its temporary directory first: its date is the directory's last use too.
  const temps = await Promise.all(names.filter((n) => TEMP_NAME.test(n)).map(async (n) => (await rt.fs.stat(rt.path.join(dir, n)))?.mtimeMs ?? 0));
  const sizes = measure ? await mapLimit(names.filter((n) => FRAME_NAME.test(n)), 16, async (n) => (await rt.fs.stat(rt.path.join(dir, n)))?.size ?? 0) : [];
  const mark = await readMark(rt, dir);
  return { key, bytes: sizes.reduce((a, b) => a + b, 0), used: Math.max(mark.used ?? info.mtimeMs, ...temps), ...(mark.source === undefined ? {} : { source: mark.source }) };
};

/** The directories of the project's frame cache that are ours. measure: also read every picture's size. */
export const listFrameDirs = async (rt: Runtime, root: string, measure = true): Promise<FrameDir[]> => {
  const names = await rt.fs.readdir(rt.path.join(root, FOOTAGE_CACHE)).catch(() => [] as string[]);
  const dirs = await mapLimit(names.filter((n) => n !== HOLDS_DIR), 4, (n) => readDir(rt, root, n, measure));
  return dirs.filter((d): d is FrameDir => d !== undefined);
};

export interface SweepRules {
  /** The directories this run shows. */
  needed: ReadonlySet<string>;
  /** The clips the project has now (sourceId); absent when the run did not read them, then no directory counts as stale. */
  sources?: ReadonlySet<string>;
  /** The directories a running preview or render shows. */
  held: ReadonlySet<string>;
  /** When this run started: what was used since by another run stays. */
  started: number;
  now: number;
  /** Infinity: no size cap (a run that does not know what the timeline shows). */
  capBytes: number;
  /** The final video is written: what this run showed goes too. */
  drop?: boolean;
}

export interface SweepPlan {
  remove: FrameDir[];
  /** Set when what this run shows is alone larger than the cap: it stays, and the command says so. */
  over?: { neededBytes: number; capBytes: number };
}

/** Which directories go. A function of its arguments, so that every rule can be tested without a disk. */
export const planSweep = (dirs: readonly FrameDir[], rules: SweepRules): SweepPlan => {
  const needed = (d: FrameDir): boolean => rules.needed.has(d.key);
  // Never ours to remove: shown by a running preview or render, or used since this run started by another one.
  const guarded = (d: FrameDir): boolean => rules.held.has(d.key) || (!needed(d) && d.used >= rules.started);
  const stale = (d: FrameDir): boolean => rules.sources !== undefined && (d.source === undefined || !rules.sources.has(d.source));
  const aged = (d: FrameDir): boolean => d.used < rules.now - CACHE_MAX_AGE_MS;
  const gone = new Set(dirs.filter((d) => !guarded(d) && (rules.drop ? true : !needed(d) && (stale(d) || aged(d)))).map((d) => d.key));
  // Above the cap: the least recently used ones this run does not show, until the rest fits.
  let total = dirs.filter((d) => !gone.has(d.key)).reduce((sum, d) => sum + d.bytes, 0);
  for (const d of dirs.filter((x) => !gone.has(x.key) && !guarded(x) && !needed(x)).sort((a, b) => a.used - b.used || a.key.localeCompare(b.key))) {
    if (total <= rules.capBytes) break;
    gone.add(d.key);
    total -= d.bytes;
  }
  const neededBytes = dirs.filter((d) => needed(d) && !gone.has(d.key)).reduce((sum, d) => sum + d.bytes, 0);
  return { remove: dirs.filter((d) => gone.has(d.key)), ...(neededBytes > rules.capBytes ? { over: { neededBytes, capBytes: rules.capBytes } } : {}) };
};

export interface SweepOptions {
  needed?: readonly string[];
  sources?: readonly string[];
  /** When the run started (ms). */
  started: number;
  /** Infinity leaves the size out, and the pictures unmeasured. Default: capBytes(rt). */
  capBytes?: number;
  drop?: boolean;
  /** The hold of this run itself, which does not protect anything from it. */
  ownHold?: string;
  /** Say what would go, remove nothing. */
  dryRun?: boolean;
}

export interface SweepResult {
  removed: FrameDir[];
  freedBytes: number;
  /** What is left, measured (0 when the pictures were not measured). */
  bytes: number;
  over?: { neededBytes: number; capBytes: number };
}

/** Applies planSweep to the project's frame cache. root: the project directory, absolute. */
export const sweepFrames = async (rt: Runtime, root: string, o: SweepOptions): Promise<SweepResult> => {
  const cap = o.capBytes ?? capBytes(rt);
  const now = rt.now().getTime();
  const dirs = await listFrameDirs(rt, root, Number.isFinite(cap) || o.dryRun === true || o.drop === true);
  if (!dirs.length) return { removed: [], freedBytes: 0, bytes: 0 };
  const holds = await liveHolds(rt, root, now, o.ownHold);
  if (holds.unknown) return { removed: [], freedBytes: 0, bytes: dirs.reduce((sum, d) => sum + d.bytes, 0) };
  const plan = planSweep(dirs, { needed: new Set(o.needed ?? []), ...(o.sources ? { sources: new Set(o.sources) } : {}), held: holds.keys, started: o.started, now, capBytes: cap, ...(o.drop ? { drop: true } : {}) });
  if (!o.dryRun) for (const d of plan.remove) await rt.fs.rm(rt.path.join(root, FOOTAGE_CACHE, d.key));
  const freedBytes = plan.remove.reduce((sum, d) => sum + d.bytes, 0);
  return { removed: plan.remove, freedBytes, bytes: dirs.reduce((sum, d) => sum + d.bytes, 0) - freedBytes, ...(plan.over ? { over: plan.over } : {}) };
};
