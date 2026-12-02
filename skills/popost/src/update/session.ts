/**
 * What every command does about updates, around its own work (main.ts): before it runs, tell what is already known
 * (a newer version exists); while it runs, ask the registry in the background when the last answer is a day old; when
 * it ends, give that request a moment and drop it. A command never waits for the registry, so a version learnt during
 * one command is announced by the next.
 *
 * The notice is one line on stderr and an `update` field in the JSON object the command prints, at most once a day for
 * one version. Nothing happens in a host (the web workbench), without a popost home, in CI, with
 * `POPOST_NO_UPDATE_CHECK=1`, or for any installation other than the published package installed globally with npm
 * (update/install-kind.ts). Nothing here can fail a command.
 */
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import { VERSION } from '../version';
import { checkIsFresh, refreshCheck, runningPublished } from './check';
import { installKind } from './install-kind';
import { offer } from './semver';
import { DAY_MS, readState, since, switchedOn, updatePaths, writeState, type CheckState, type UpdatePaths } from './state';

export const NO_CHECK_ENV = 'POPOST_NO_UPDATE_CHECK';
export const UPDATE_COMMAND = 'popost update';
/** How long the end of a command waits for a registry request that is still open. */
export const GRACE_MS = 300;

export interface UpdateSession {
  /** The runtime the command runs with: the given one, plus the `update` field for its JSON output when there is news. */
  readonly rt: Runtime;
  /** After the command: lets the background request finish within the grace, then drops it. Never throws. */
  close(): Promise<void>;
}

/** Commands that are services or handle updates themselves: no check and no notice. */
const SILENT = new Set(['serve', 'update']);

/** The directory of the update state when this run takes part at all. */
export const activePaths = (rt: Runtime, command: string): UpdatePaths | undefined => {
  if (SILENT.has(command) || rt.editorHost || !rt.install) return undefined;
  if (switchedOn(rt.env.CI) || switchedOn(rt.env[NO_CHECK_ENV])) return undefined;
  return updatePaths(rt);
};

export const availableMessage = (latest: string): string =>
  msg(`popost ${latest} is available (this is ${VERSION}); run: ${UPDATE_COMMAND}`, `popost ${latest} 已发布（当前是 ${VERSION}）；运行：${UPDATE_COMMAND}`);

interface News {
  readonly lines: string[];
  readonly fields: Record<string, unknown>;
}

/** A newer published version that was not announced today. Records the announcement. */
const noticeNews = async (rt: Runtime, paths: UpdatePaths, check: CheckState | null, news: News): Promise<void> => {
  const latest = check?.latest;
  if (!check || !latest || offer(VERSION, latest) === 'none' || runningPublished(check) !== true) return;
  if (check.noticed?.version === latest && since(rt, check.noticed.at) < DAY_MS) return;
  news.lines.push(availableMessage(latest));
  Object.assign(news.fields, { latest, command: UPDATE_COMMAND });
  await writeState(rt, paths.check, { ...check, noticed: { version: latest, at: rt.now().toISOString() } });
};

/** The fields for the first JSON object the command prints; later documents of the same command are left alone. */
const once = (fields: Record<string, unknown>): (() => Record<string, unknown> | undefined) => {
  let given = false;
  return () => {
    if (given) return undefined;
    given = true;
    return { update: fields };
  };
};

const settleWithin = async (work: Promise<unknown>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
};

const IDLE = (rt: Runtime): UpdateSession => ({ rt, close: async () => undefined });

export const openUpdateSession = async (rt: Runtime, command: string): Promise<UpdateSession> => {
  try {
    const paths = activePaths(rt, command);
    if (!paths) return IDLE(rt);
    const check = await readState<CheckState>(rt, paths.check);
    const due = !checkIsFresh(rt, check);
    if (!due && offer(VERSION, check?.latest) === 'none') return IDLE(rt); // the usual run: one small file read
    if ((await installKind(rt)).kind !== 'global') return IDLE(rt);
    const news: News = { lines: [], fields: { current: VERSION } };
    await noticeNews(rt, paths, check, news);
    for (const line of news.lines) rt.stderr(`${line}\n`);
    const stop = new AbortController();
    const pending = due ? refreshCheck(rt, paths, stop.signal).catch(() => null) : undefined;
    return {
      rt: news.lines.length ? { ...rt, jsonExtras: once({ ...news.fields, message: news.lines.join(' ') }) } : rt,
      close: async () => {
        if (!pending) return;
        await settleWithin(pending, GRACE_MS);
        stop.abort();
      },
    };
  } catch {
    return IDLE(rt);
  }
};
