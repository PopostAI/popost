/**
 * The update itself, for `popost update` and for the automatic update, which runs the same command in the background.
 * The installation that is in use is never half replaced:
 *
 * 1. npm installs the new package and its dependencies into a staging directory beside the installed one:
 *    `npm install -g --prefix <global node_modules>/.popost-update-<id> popost@latest`, with the npm of the running Node
 *    when it is there (npm's own script, started with this Node), else the `npm` on PATH. A download that fails, a
 *    registry that is down or a full disk ends here, with the installation untouched.
 * 2. The staged package is checked: it is `popost`, its version is newer than the running one, and its command line
 *    starts under this Node (`--version`).
 * 3. The swap: the installed directory is renamed aside and the staged one renamed into its place (two renames in one
 *    directory, one directly after the other; the first is undone when the second fails). The `popost` link npm made in
 *    `bin` points at the same path and stays as it is. A command that is running keeps the code it loaded; a command
 *    that starts sees the old package or the new one, never a partial one. Node has no single call that exchanges two
 *    directories, so for the instant between the two renames the package is missing: a command that is loading its
 *    modules in exactly that instant fails to start and works when run again.
 * 4. `<node> <package>/dist/cli.js install`: the NEW package's `install`, started as a new process (the code in this
 *    process is the old version), so every agent's Skill copy matches the new command line.
 *
 * The command line is replaced first and the Skill copies second. When step 4 fails, the new command line stays (it is
 * complete and works with the older Skill text, which is at most one release behind) and the result says to run
 * `popost install`. The package name and the registry are never taken from a registry answer: the name is fixed and
 * npm uses the registry it is configured for.
 */
import { errorText } from '../core/util';
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import { VERSION } from '../version';
import { PACKAGE_NAME, type InstallKind } from './install-kind';
import { compareVersions, parseVersion } from './semver';

export type GlobalInstall = Extract<InstallKind, { kind: 'global' }>;

export const MANUAL_COMMAND = `npm install -g ${PACKAGE_NAME}@latest && popost install`;

/** How npm is started: its own script with the running Node, or the `npm` on PATH. */
export const npmCommand = async (rt: Runtime, target: GlobalInstall): Promise<string[]> => {
  const bin = rt.path.dirname(target.install.execPath);
  const script = rt.platform === 'win32'
    ? rt.path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : rt.path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    if ((await rt.fs.stat(script))?.isFile) return [target.install.execPath, script];
  } catch {
    // not readable: the npm on PATH
  }
  return ['npm'];
};

const STAGING = '.popost-update-';
const ASIDE = '.popost-old-';

export interface UpdatePlan {
  /** Where npm installs the new package before the swap. */
  readonly staging: string;
  /** The package inside the staging directory. */
  readonly staged: string;
  readonly npm: string[];
  /** The new command line's `--version`, run from the staging directory before the swap. */
  readonly verify: string[];
  /** The new package's `popost install`, run after the swap. */
  readonly install: string[];
}

/** `spec` is `latest` or an exact version that was read as plain semver; nothing else is ever put on the command line. */
export const updatePlan = async (rt: Runtime, target: GlobalInstall, spec: string): Promise<UpdatePlan> => {
  const wanted = spec === 'latest' || parseVersion(spec) ? spec : 'latest';
  const node = target.install.execPath;
  const staging = rt.path.join(rt.path.dirname(target.root), `${STAGING}${rt.randomUUID().slice(0, 8)}`);
  const staged = rt.platform === 'win32' ? rt.path.join(staging, 'node_modules', PACKAGE_NAME) : rt.path.join(staging, 'lib', 'node_modules', PACKAGE_NAME);
  return {
    staging,
    staged,
    npm: [...(await npmCommand(rt, target)), 'install', '-g', '--prefix', staging, `${PACKAGE_NAME}@${wanted}`, '--no-fund', '--no-audit', '--loglevel=error'],
    verify: [node, rt.path.join(staged, 'dist', 'cli.js'), '--version'],
    install: [node, rt.path.join(target.root, 'dist', 'cli.js'), 'install'],
  };
};

export type UpdateOutcome =
  /** `version` is what is installed now: the running version when the registry had nothing newer. */
  | { readonly status: 'ok'; readonly version: string; readonly install: Record<string, unknown> }
  /** The command line is new; the Skill copies are not. */
  | { readonly status: 'skill-failed'; readonly version: string; readonly reason: string; readonly install?: Record<string, unknown> }
  | { readonly status: 'failed'; readonly reason: string };

const tail = (text: string, max = 600): string => {
  const clean = text.trim().replace(/\s+\n/g, '\n');
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
};

const npmFailure = (code: number, stderr: string): string => {
  const detail = tail(stderr);
  const denied = /\b(EACCES|EPERM|EROFS)\b/.test(stderr);
  const why = denied
    ? msg('the global npm directory cannot be written by this user', '当前用户不能写入 npm 全局目录')
    : msg(`npm ended with code ${code}`, `npm 以退出码 ${code} 结束`);
  return `${why}${detail ? `: ${detail}` : ''}`;
};

/** The version of the popost package in `root`; null when it is not one. */
const packageVersion = async (rt: Runtime, root: string): Promise<string | null> => {
  try {
    const data = JSON.parse(await rt.fs.readText(rt.path.join(root, 'package.json'))) as { name?: unknown; version?: unknown };
    return data.name === PACKAGE_NAME && parseVersion(data.version) ? (data.version as string) : null;
  } catch {
    return null;
  }
};

/** Leftovers of an update that was interrupted (only one update runs at a time, so none of them is in use). */
const clearLeftovers = async (rt: Runtime, modules: string): Promise<void> => {
  try {
    for (const name of await rt.fs.readdir(modules))
      if (name.startsWith(STAGING) || name.startsWith(ASIDE)) await rt.fs.rm(rt.path.join(modules, name)).catch(() => undefined);
  } catch {
    // nothing to clear
  }
};

/** Steps 1 and 2: the new package, complete and checked, in the staging directory. Returns its version, or why not. */
const stage = async (rt: Runtime, plan: UpdatePlan, spec: string, cwd: string): Promise<{ version: string } | { reason: string }> => {
  try {
    const result = await rt.programs!.run(plan.npm, { cwd });
    if (result.code !== 0) return { reason: npmFailure(result.code, result.stderr) };
  } catch (error) {
    const notFound = (error as { code?: unknown })?.code === 'ENOENT';
    return { reason: notFound ? msg('npm was not found for this Node', '没有找到这个 Node 对应的 npm') : errorText(error) };
  }
  const version = await packageVersion(rt, plan.staged);
  if (!version || (spec !== 'latest' && version !== spec))
    return { reason: msg(`npm finished, but what it installed is not popost${spec === 'latest' ? '' : ` ${spec}`}`, `npm 已结束，但装下来的不是 popost${spec === 'latest' ? '' : ` ${spec}`}`) };
  if (compareVersions(parseVersion(version)!, parseVersion(VERSION)!) <= 0) return { version };
  try {
    const started = await rt.programs!.run(plan.verify, { cwd });
    const said = new TextDecoder().decode(started.stdout).trim();
    if (started.code !== 0 || said !== version)
      return { reason: msg(`popost ${version} does not start with this Node: ${tail(started.stderr) || said || `exit code ${started.code}`}`, `popost ${version} 在当前 Node 下无法启动：${tail(started.stderr) || said || `退出码 ${started.code}`}`) };
  } catch (error) {
    return { reason: errorText(error) };
  }
  return { version };
};

/** Step 3. Throws when the installed directory could not be replaced; the error says whether it is the old one again. */
const swap = async (rt: Runtime, plan: UpdatePlan, target: GlobalInstall): Promise<void> => {
  const root = target.root;
  const aside = rt.path.join(rt.path.dirname(root), `${ASIDE}${rt.path.basename(plan.staging).slice(STAGING.length)}`);
  try {
    await target.install.replaceDir(plan.staged, root, aside);
  } catch (error) {
    if ((error as { restored?: unknown })?.restored === false)
      throw new Error(msg(`${errorText(error)}; the installed package is now at ${aside}: move it back to ${root}, or run ${MANUAL_COMMAND}`, `${errorText(error)}；原来的包现在在 ${aside}：请把它移回 ${root}，或运行 ${MANUAL_COMMAND}`));
    throw new Error(msg(`${errorText(error)}; it is unchanged`, `${errorText(error)}；它没有被改动`));
  }
  await rt.fs.rm(aside).catch(() => undefined); // a leftover is cleared by the next update
};

/** Step 4: the new package's `popost install`, and what it reported (without its long how-to-use text). */
const refreshSkill = async (rt: Runtime, argv: readonly string[], cwd: string): Promise<{ ok: boolean; report?: Record<string, unknown>; reason?: string }> => {
  try {
    const result = await rt.programs!.run(argv, { cwd });
    let report: Record<string, unknown> | undefined;
    try {
      const { next: _next, skipped, ...rest } = JSON.parse(new TextDecoder().decode(result.stdout)) as Record<string, unknown>;
      // The agents that are not on this machine, by id: their reasons are long and the same every time.
      report = { ...rest, ...(Array.isArray(skipped) ? { skipped: skipped.map((entry: { agent?: unknown }) => entry?.agent) } : {}) };
    } catch {
      report = undefined;
    }
    if (result.code === 0 && report?.ok === true) return { ok: true, report };
    return { ok: false, ...(report ? { report } : {}), reason: typeof report?.error === 'string' ? report.error : tail(result.stderr) || msg(`popost install ended with code ${result.code}`, `popost install 以退出码 ${result.code} 结束`) };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
};

/**
 * Runs the steps. `skipNpm`: the registry said the running version is the newest, so only the Skill copies are
 * refreshed. A registry whose `latest` is not newer than the running version changes nothing either. `holdSwap` is
 * asked directly before the swap and returns the reason the installed copy must stay as it is, or null.
 */
export const performUpdate = async (
  rt: Runtime,
  target: GlobalInstall,
  spec: string,
  options: { skipNpm?: boolean; holdSwap?: () => Promise<string | null> } = {},
): Promise<UpdateOutcome> => {
  const plan = await updatePlan(rt, target, spec);
  const cwd = rt.homeDir ?? rt.cwd; // never inside the package directory, which is replaced
  let version = VERSION;
  if (!options.skipNpm) {
    await clearLeftovers(rt, rt.path.dirname(target.root));
    try {
      const staged = await stage(rt, plan, spec, cwd);
      if ('reason' in staged) return { status: 'failed', reason: staged.reason };
      if (staged.version !== VERSION && compareVersions(parseVersion(staged.version)!, parseVersion(VERSION)!) > 0) {
        // npm took its time: what was true when the update started (no other popost process) is asked again now.
        const held = await options.holdSwap?.();
        if (held) return { status: 'failed', reason: held };
        try {
          await swap(rt, plan, target);
        } catch (error) {
          return { status: 'failed', reason: msg(`${target.root} could not be replaced: ${errorText(error)}`, `无法替换 ${target.root}：${errorText(error)}`) };
        }
        version = staged.version;
      }
    } finally {
      await rt.fs.rm(plan.staging).catch(() => undefined);
    }
  }
  const skill = await refreshSkill(rt, plan.install, cwd);
  if (!skill.ok) return { status: 'skill-failed', version, reason: skill.reason ?? '', ...(skill.report ? { install: skill.report } : {}) };
  return { status: 'ok', version, install: skill.report ?? {} };
};

export const restartHint = (): string =>
  msg('Restart the agent or start a new chat if it does not see the new Skill.', '如果 Agent 没有读到新的 Skill，请重启 Agent 或开一个新对话。');

export const skillFailedMessage = (version: string, reason: string): string =>
  msg(
    `popost ${version} is installed (this run was ${VERSION}), but the agents' Skill copies could not be refreshed: ${reason}; run: popost install`,
    `popost ${version} 已安装（本次运行的是 ${VERSION}），但各 Agent 的 Skill 副本没有更新成功：${reason}；请运行：popost install`,
  );
