/**
 * What the update mechanism remembers, in `<popost home>/update/` (the popost home is the directory of the stored key,
 * credentials.ts; a host without one remembers nothing and never checks):
 *
 * - `check.json`: the latest published version and when it was learnt (one registry request a day at most).
 * - `attempt.json`: the last automatic update: its target, when it started, how it ended, whether that was reported.
 * - `settings.json`: `{"auto": false}` after `popost update --auto off`.
 * - `update.lock`: held by the one process that is updating. `update.log`: what the background update printed.
 * - `running/<pid>.json`: one file per popost process that is running, so an update never starts under another one.
 *
 * Every file is small JSON written through a temporary file and a rename. Reads never throw: a missing or damaged file
 * is the same as no file, and a write that fails (a read-only home) is ignored, since no command may fail over this.
 */
import { credentialsDir } from '../credentials';
import type { Runtime } from '../runtime';

export const UPDATE_DIR = 'update';
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** A lock or a started attempt older than this belongs to a process that died. */
export const STALE_MS = 30 * 60_000;

export interface CheckState {
  /** The version the registry's `latest` tag named. */
  readonly latest?: string;
  /** The registry marks `latest` as deprecated: it is announced, and never installed automatically. */
  readonly deprecated?: boolean;
  /** ISO time of the last answer. */
  readonly checkedAt?: string;
  /** ISO time of the last request, answered or not: a failed one is retried after an hour, not on every command. */
  readonly triedAt?: string;
  /** Whether the registry has the version that was running (`false`: a build that was never published is left alone). */
  readonly running?: { readonly version: string; readonly published: boolean };
  /** The notice last shown, so one version is announced once a day and not by every command. */
  readonly noticed?: { readonly version: string; readonly at: string };
}

export type AttemptStatus = 'started' | 'ok' | 'skill-failed' | 'failed';

export interface AttemptState {
  /** The version the update was to install. */
  readonly version: string;
  /** The version that started it. */
  readonly from: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** `skill-failed`: the command line was updated, the agents' Skill copies were not. */
  readonly status: AttemptStatus;
  readonly reason?: string;
  /** The outcome was told to the user once. */
  readonly reported?: boolean;
}

export interface SettingsState {
  readonly auto?: boolean;
}

export interface LockState {
  readonly pid: number;
  readonly at: string;
}

export interface UpdatePaths {
  readonly dir: string;
  readonly check: string;
  readonly attempt: string;
  readonly settings: string;
  readonly lock: string;
  readonly log: string;
  readonly running: string;
}

/** `undefined` when this host has no persistent popost home. */
export const updatePaths = (rt: Runtime): UpdatePaths | undefined => {
  const home = credentialsDir(rt);
  if (home === undefined) return undefined;
  const dir = rt.path.join(home, UPDATE_DIR);
  const at = (name: string) => rt.path.join(dir, name);
  return { dir, check: at('check.json'), attempt: at('attempt.json'), settings: at('settings.json'), lock: at('update.lock'), log: at('update.log'), running: at('running') };
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const readState = async <T extends object>(rt: Runtime, file: string): Promise<T | null> => {
  try {
    if (!(await rt.fs.stat(file))) return null;
    const data: unknown = JSON.parse(await rt.fs.readText(file));
    return isObject(data) ? (data as T) : null;
  } catch {
    return null;
  }
};

/** True when the file was written. */
export const writeState = async (rt: Runtime, file: string, value: object): Promise<boolean> => {
  const tmp = `${file}.${rt.randomUUID().slice(0, 8)}.tmp`;
  try {
    await rt.fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
    await rt.fs.rename(tmp, file);
    return true;
  } catch {
    await rt.fs.rm(tmp).catch(() => undefined);
    return false;
  }
};

export const removeState = async (rt: Runtime, file: string): Promise<void> => {
  await rt.fs.rm(file).catch(() => undefined);
};

/** Milliseconds since an ISO time; infinite when there is none or it cannot be read (so "long ago"). */
export const since = (rt: Runtime, iso: string | undefined): number => {
  const then = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(then) ? Number.POSITIVE_INFINITY : rt.now().getTime() - then;
};

/** An environment switch that is on: set to anything but nothing, `0`, `false`, `no` or `off`. */
export const switchedOn = (value: string | undefined): boolean => !['', '0', 'false', 'no', 'off'].includes((value ?? '').trim().toLowerCase());

/**
 * The update lock: one process updates at a time. Taken by creating the file exclusively; a lock whose process is gone,
 * or that is older than half an hour, is a leftover and is replaced. False when another update holds it.
 */
export const takeLock = async (rt: Runtime, paths: UpdatePaths): Promise<boolean> => {
  const install = rt.install;
  if (!install) return false;
  const mine = JSON.stringify({ pid: install.pid, at: rt.now().toISOString() } satisfies LockState);
  try {
    if (await install.createExclusive(paths.lock, mine)) return true;
    if (await lockHolder(rt, paths)) return false;
    await removeState(rt, paths.lock);
    return await install.createExclusive(paths.lock, mine);
  } catch {
    return false;
  }
};

/** The live process that holds the lock, or null (no lock, or a leftover). */
export const lockHolder = async (rt: Runtime, paths: UpdatePaths): Promise<LockState | null> => {
  const held = await readState<LockState>(rt, paths.lock);
  if (!held || typeof held.pid !== 'number' || !rt.install?.isAlive(held.pid) || since(rt, held.at) >= STALE_MS) return null;
  return held;
};

export const releaseLock = async (rt: Runtime, paths: UpdatePaths): Promise<void> => {
  const held = await readState<LockState>(rt, paths.lock);
  if (held?.pid === rt.install?.pid) await removeState(rt, paths.lock);
};

export interface RunningState {
  readonly pid: number;
  /** The package directory the process runs from: only processes of the same installation count. */
  readonly root: string;
  readonly command: string;
  readonly at: string;
}

const runningFile = (rt: Runtime, paths: UpdatePaths, pid: number): string => rt.path.join(paths.running, `${pid}.json`);

/** Notes that this process is running a command, until `unregisterRunning`. A process that dies leaves a file that is cleared later. */
export const registerRunning = async (rt: Runtime, paths: UpdatePaths, command: string): Promise<void> => {
  const install = rt.install;
  if (!install) return;
  await writeState(rt, runningFile(rt, paths, install.pid), { pid: install.pid, root: install.packageRoot, command, at: rt.now().toISOString() } satisfies RunningState);
};

export const unregisterRunning = async (rt: Runtime, paths: UpdatePaths): Promise<void> => {
  if (rt.install) await removeState(rt, runningFile(rt, paths, rt.install.pid));
};

/** The other live popost processes of this installation (a long render, an editor or Studio service); clears leftovers. */
export const othersRunning = async (rt: Runtime, paths: UpdatePaths): Promise<RunningState[]> => {
  const install = rt.install;
  if (!install) return [];
  let names: string[];
  try {
    names = (await rt.fs.stat(paths.running)) ? await rt.fs.readdir(paths.running) : [];
  } catch {
    return [];
  }
  const others: RunningState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = rt.path.join(paths.running, name);
    const entry = await readState<RunningState>(rt, file);
    if (!entry || typeof entry.pid !== 'number' || !install.isAlive(entry.pid)) await removeState(rt, file);
    else if (entry.pid !== install.pid && entry.root === install.packageRoot) others.push(entry);
  }
  return others;
};
