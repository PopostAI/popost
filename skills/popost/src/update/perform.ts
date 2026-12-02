/**
 * The update itself, for `popost update` and for the automatic update, which runs the same command in the background:
 *
 * 1. `npm install -g --prefix <the prefix this copy is in> popost@latest`, with the npm of the running Node when it is
 *    there (npm's own script, started with this Node), else the `npm` on PATH. The prefix is named so that the copy that
 *    is running is the one replaced, whichever Node or npm is first on PATH.
 * 2. `<node> <package>/dist/cli.js install`: the NEW package's `install`, started as a new process (the code in this
 *    process is the old version), so every agent's Skill copy matches the new command line.
 *
 * The command line is replaced first and the Skill copies second. When step 2 fails, the new command line stays (it is
 * complete and works with the older Skill text, which is at most one release behind) and the result says to run
 * `popost install`. The package name and the registry are never taken from a registry answer: the name is fixed and
 * npm uses the registry it is configured for.
 */
import { errorText } from '../core/util';
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import { VERSION } from '../version';
import { PACKAGE_NAME, type InstallKind } from './install-kind';
import { parseVersion } from './semver';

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

/** `spec` is `latest` or an exact version that was read as plain semver; nothing else is ever put on the command line. */
export const updateCommands = async (rt: Runtime, target: GlobalInstall, spec: string): Promise<{ npm: string[]; install: string[] }> => {
  const wanted = spec === 'latest' || parseVersion(spec) ? spec : 'latest';
  return {
    npm: [...(await npmCommand(rt, target)), 'install', '-g', '--prefix', target.prefix, `${PACKAGE_NAME}@${wanted}`, '--no-fund', '--no-audit', '--loglevel=error'],
    install: [target.install.execPath, rt.path.join(target.root, 'dist', 'cli.js'), 'install'],
  };
};

export type UpdateOutcome =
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

/** The version of the package on disk now. */
const installedVersion = async (rt: Runtime, root: string): Promise<string | null> => {
  try {
    const data = JSON.parse(await rt.fs.readText(rt.path.join(root, 'package.json'))) as { name?: unknown; version?: unknown };
    return data.name === PACKAGE_NAME && parseVersion(data.version) ? (data.version as string) : null;
  } catch {
    return null;
  }
};

/** Step 2: the new package's `popost install`, and what it reported (without its long how-to-use text). */
const refreshSkill = async (rt: Runtime, argv: readonly string[], cwd: string): Promise<{ ok: boolean; report?: Record<string, unknown>; reason?: string }> => {
  try {
    const result = await rt.programs!.run(argv, { cwd });
    let report: Record<string, unknown> | undefined;
    try {
      const { next: _next, ...rest } = JSON.parse(new TextDecoder().decode(result.stdout)) as Record<string, unknown>;
      report = rest;
    } catch {
      report = undefined;
    }
    if (result.code === 0 && report?.ok === true) return { ok: true, report };
    return { ok: false, ...(report ? { report } : {}), reason: typeof report?.error === 'string' ? report.error : tail(result.stderr) || msg(`popost install ended with code ${result.code}`, `popost install 以退出码 ${result.code} 结束`) };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
};

/** Runs both steps. `skipNpm`: the newest version is already installed, only the Skill copies are refreshed. */
export const performUpdate = async (rt: Runtime, target: GlobalInstall, spec: string, options: { skipNpm?: boolean } = {}): Promise<UpdateOutcome> => {
  const commands = await updateCommands(rt, target, spec);
  const cwd = rt.homeDir ?? rt.cwd; // never inside the package directory, which npm replaces
  if (!options.skipNpm) {
    try {
      const result = await rt.programs!.run(commands.npm, { cwd });
      if (result.code !== 0) return { status: 'failed', reason: npmFailure(result.code, result.stderr) };
    } catch (error) {
      const notFound = (error as { code?: unknown })?.code === 'ENOENT';
      return { status: 'failed', reason: notFound ? msg('npm was not found for this Node', '没有找到这个 Node 对应的 npm') : errorText(error) };
    }
  }
  const version = await installedVersion(rt, target.root);
  if (!version) return { status: 'failed', reason: msg(`npm finished, but ${target.root} is not a readable popost package`, `npm 已结束，但 ${target.root} 不是可读取的 popost 包`) };
  const skill = await refreshSkill(rt, commands.install, cwd);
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
