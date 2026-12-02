/**
 * `popost update [--check] [--dry-run]`: installs the newest published package with npm, then runs the new package's
 * `popost install` so every agent's Skill copy matches. Only the published package installed globally with npm is
 * updated; a source checkout, a supplied build, a copy inside a project and a host say why they are left alone.
 */
import { withArgs, type CommandSpec, type ParsedArgs } from '../args';
import { errorText, fail, printJson } from '../core/util';
import { msg } from '../i18n';
import type { CommandMain, Runtime } from '../runtime';
import { fetchLatest, fetchPublished, registryUrl, runningPublished } from '../update/check';
import { installKind, type InstallKind } from '../update/install-kind';
import { MANUAL_COMMAND, performUpdate, restartHint, skillFailedMessage, updateCommands, type GlobalInstall } from '../update/perform';
import { offer } from '../update/semver';
import { lockHolder, readState, releaseLock, takeLock, updatePaths, type CheckState, type UpdatePaths } from '../update/state';
import { VERSION } from '../version';

const OUTPUT = `output: {"ok": true, "previous", "version", "updated": true|false, "install": what popost install reported ({"installed": [{"agent", "skillDir", "status"}], "skipped"}), "next"}
--check: {"ok": true, "current", "latest", "updateAvailable", "major" (a new major version), "install": "global|source|pinned|local|host", "canUpdate", "reason" (why not)}
--dry-run: {"ok": true, "dryRun": true, "current", "latest", "wouldRun": [[npm command], [install command]]}
failure: {"ok": false, "error", "manual": the commands to run by hand} exit 1; nothing is left half installed by popost itself`;

const description = (): string =>
  msg(
    `Update popost: install the newest published package with npm (npm install -g popost@latest, into the npm prefix this copy is in), then run the new package's popost install, so the command line and every agent's Skill copy are the same version. Projects, sign-in and settings are kept. --check only compares this version with the published one and changes nothing; --dry-run shows the commands that would run. Only the published package installed globally with npm is updated: a source checkout, a supplied or pre-release build, a copy inside a project or the npx cache, and popost inside a host are left alone, and the output says why.

${OUTPUT}`,
    `更新 popost：用 npm 安装最新发布的包（npm install -g popost@latest，装到当前这份所在的 npm prefix），再运行新包的 popost install，让命令行和各 Agent 的 Skill 副本是同一个版本。工程、登录和设置都保留。--check 只比较当前版本和已发布版本，不做任何改动；--dry-run 显示将要运行的命令。只更新用 npm 全局安装的发布版：源码目录、随附的固定版本或预发布版本、工程内或 npx 缓存里的副本、宿主里的 popost 都不动，并在输出里说明原因。

${OUTPUT}`,
  );

const spec = (): CommandSpec => ({
  prog: 'popost update',
  description: description(),
  options: [
    { flag: '--check', kind: 'flag', help: msg('compare this version with the published one; change nothing', '只比较当前版本和已发布版本，不做改动') },
    { flag: '--dry-run', kind: 'flag', help: msg('show the commands that would run; change nothing', '只显示将要运行的命令，不做改动') },
  ],
});

/** The published version, or the reason it could not be learnt. */
const latestNow = async (rt: Runtime): Promise<{ latest?: string; error?: string }> => {
  try {
    return { latest: await fetchLatest(rt) };
  } catch (error) {
    return { error: msg(`the npm registry (${await registryUrl(rt)}) could not be asked: ${errorText(error)}`, `无法询问 npm registry（${await registryUrl(rt)}）：${errorText(error)}`) };
  }
};

/**
 * A global copy whose version the registry does not have is a build someone installed from a file: left alone. Asked
 * once and remembered by the check; when the registry cannot be asked, the answer is "published" and npm decides.
 */
const unpublished = async (rt: Runtime, paths: UpdatePaths | undefined): Promise<boolean> => {
  const known = paths ? runningPublished(await readState<CheckState>(rt, paths.check)) : undefined;
  if (known !== undefined) return !known;
  try {
    return !(await fetchPublished(rt, VERSION));
  } catch {
    return false;
  }
};

const unpublishedReason = (): string =>
  msg(
    `popost ${VERSION} is not a version on the npm registry: this is a build installed from a file, and it is not replaced by a registry release`,
    `npm registry 上没有 popost ${VERSION}：这是从文件安装的构建，不用 npm 上的发布版替换`,
  );

/** The global installation that may be updated, or why this one is left alone. */
const updatable = async (rt: Runtime, paths: UpdatePaths | undefined): Promise<{ target?: GlobalInstall; kind: InstallKind['kind']; reason?: string }> => {
  const found = await installKind(rt);
  if (found.kind !== 'global') return { kind: found.kind, reason: found.reason };
  if (await unpublished(rt, paths)) return { kind: 'pinned', reason: unpublishedReason() };
  return { kind: 'global', target: found };
};

const check = async (rt: Runtime, paths: UpdatePaths | undefined): Promise<number> => {
  const { latest, error } = await latestNow(rt);
  if (!latest) return fail(rt, error ?? '', 1, { current: VERSION });
  const { kind, reason } = await updatable(rt, paths);
  const offered = offer(VERSION, latest);
  printJson(rt, {
    ok: true,
    current: VERSION,
    latest,
    updateAvailable: offered !== 'none',
    ...(offered === 'major' ? { major: true } : {}),
    install: kind,
    canUpdate: kind === 'global',
    ...(reason ? { reason } : {}),
    ...(offered !== 'none' && kind === 'global' ? { command: 'popost update' } : {}),
  }, true);
  return 0;
};

const refuse = (rt: Runtime, kind: string, reason: string): number =>
  fail(rt, msg(`popost update does not change this installation: ${reason}`, `popost update 不改动这份安装：${reason}`), 1, { current: VERSION, install: kind });

const run = async (rt: Runtime, args: ParsedArgs): Promise<number> => {
  const paths = updatePaths(rt);
  if (args.flag('check')) return check(rt, paths);
  const { target, kind, reason } = await updatable(rt, paths);
  if (!target || !paths) return refuse(rt, kind, reason ?? '');
  const { latest } = await latestNow(rt);
  if (args.flag('dry-run')) {
    const commands = await updateCommands(rt, target, 'latest');
    printJson(rt, { ok: true, dryRun: true, current: VERSION, ...(latest ? { latest, updateAvailable: offer(VERSION, latest) !== 'none' } : {}), prefix: target.prefix, wouldRun: [commands.npm, commands.install] }, true);
    return 0;
  }
  if (!(await takeLock(rt, paths))) {
    const holder = await lockHolder(rt, paths);
    return fail(rt, msg(`another popost update is running${holder ? ` (process ${holder.pid})` : ''}; try again when it has finished`, `另一个 popost 更新正在进行${holder ? `（进程 ${holder.pid}）` : ''}；等它结束后再试`), 1, { current: VERSION });
  }
  try {
    // The registry says this is the newest: npm has nothing to do, the Skill copies are still made to match.
    const outcome = await performUpdate(rt, target, 'latest', { skipNpm: latest !== undefined && offer(VERSION, latest) === 'none' });
    if (outcome.status === 'failed')
      return fail(rt, msg(`popost was not updated: ${outcome.reason}`, `popost 没有更新：${outcome.reason}`), 1, { current: VERSION, manual: MANUAL_COMMAND });
    if (outcome.status === 'skill-failed')
      return fail(rt, skillFailedMessage(outcome.version, outcome.reason), 1, { previous: VERSION, version: outcome.version, updated: outcome.version !== VERSION, ...(outcome.install ? { install: outcome.install } : {}), manual: 'popost install' });
    printJson(rt, { ok: true, previous: VERSION, version: outcome.version, updated: outcome.version !== VERSION, install: outcome.install, next: restartHint() }, true);
    return 0;
  } finally {
    await releaseLock(rt, paths);
  }
};

export const main: CommandMain = (argv, rt) => withArgs(argv, spec(), rt, (args) => run(rt, args));
