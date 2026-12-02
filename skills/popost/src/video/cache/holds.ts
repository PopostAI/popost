/**
 * Who shows frames of the cache right now. A preview server and every render page keep a small file in
 * <project>/.cache/video/.holds/ that lists the directories they show and is written again every HOLD_REFRESH_MS; a
 * file not written for HOLD_TTL_MS belongs to a run that was killed, and is removed. Another run never removes a
 * directory a live file lists (frames.ts), so a render that ends does not take the pictures from under an open Studio.
 */
import type { Runtime } from '../../runtime';

/** Inside the frame cache (.cache/video); not a key, so never taken for a directory of frames. */
export const HOLDS_DIR = '.holds';
const HOLDS_PATH = '.cache/video/' + HOLDS_DIR;
export const HOLD_REFRESH_MS = 30_000;
export const HOLD_TTL_MS = 120_000;
const HOLD_NAME = /^[0-9a-f-]{36}\.json$/;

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

export type HoldKind = 'preview' | 'render';

export interface FootageHold {
  readonly id: string;
  /** The directories (keys) shown from now on, in place of the ones named before. None: the file goes. */
  keep(keys: readonly string[]): Promise<void>;
  /** Ends the hold. */
  release(): Promise<void>;
}

interface HoldFile { kind: HoldKind; keys: string[]; at: number }

/** A hold of the project (root: absolute). Nothing is written until keep() names a directory. */
export const holdFootage = (rt: Runtime, root: string, kind: HoldKind): FootageHold => {
  const id = rt.randomUUID();
  const file = rt.path.join(root, HOLDS_PATH, id + '.json');
  let keys: string[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  const write = (): Promise<void> => rt.fs.writeFile(file, JSON.stringify({ kind, keys, at: rt.now().getTime() } satisfies HoldFile) + '\n');
  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  return {
    id,
    keep: async (next) => {
      keys = [...new Set(next)].sort();
      if (!keys.length) {
        stop();
        await rt.fs.rm(file);
        return;
      }
      await write();
      if (timer) return;
      timer = setInterval(() => void write().catch(() => undefined), HOLD_REFRESH_MS);
      // The hold never keeps a command alive that has nothing else to do.
      (timer as { unref?: () => void }).unref?.();
    },
    release: async () => {
      stop();
      keys = [];
      await rt.fs.rm(file).catch(() => undefined);
    },
  };
};

export interface LiveHolds {
  /** Every directory a live hold lists. */
  keys: Set<string>;
  kinds: HoldKind[];
  /** A hold file could not be read (it is being written): what it lists is not known, so nothing is removed now. */
  unknown: boolean;
}

/** The holds written within HOLD_TTL_MS, without the one named `own`; older files are removed. */
export const liveHolds = async (rt: Runtime, root: string, now: number, own?: string): Promise<LiveHolds> => {
  const dir = rt.path.join(root, HOLDS_PATH);
  const listed = (await rt.fs.readdir(dir).catch(() => [] as string[])).filter((n) => HOLD_NAME.test(n));
  // Behind a link nothing is read as a hold, and nothing is removed.
  const names = listed.length && (await isPlainInside(rt, root, dir)) ? listed : [];
  const keys = new Set<string>();
  const kinds: HoldKind[] = [];
  let unknown = false;
  for (const name of names) {
    if (own !== undefined && name === own + '.json') continue;
    const file = rt.path.join(dir, name);
    const hold = await rt.fs.readText(file).then((t) => JSON.parse(t) as Partial<HoldFile>, () => undefined);
    if (!hold || typeof hold.at !== 'number' || !Array.isArray(hold.keys)) {
      // Half written right now, or damaged: by the file's date it is either in use or left behind.
      if (((await rt.fs.stat(file))?.mtimeMs ?? 0) < now - HOLD_TTL_MS) await rt.fs.rm(file).catch(() => undefined);
      else unknown = true;
      continue;
    }
    if (hold.at < now - HOLD_TTL_MS) {
      await rt.fs.rm(file).catch(() => undefined);
      continue;
    }
    hold.keys.forEach((k) => keys.add(String(k)));
    kinds.push(hold.kind === 'preview' ? 'preview' : 'render');
  }
  return { keys, kinds, unknown };
};
