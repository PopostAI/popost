/**
 * What kind of installation is running, because only one kind is ever updated from the registry: the published package
 * installed with `npm install -g popost`. Everything else is left alone and says why:
 *
 * - `host`: the CLI runs inside a host (the popost.ai web workbench), which supplies its own version.
 * - `source`: a checkout of the repository (also `npm link` and `npm install -g <directory>`, which are links to one).
 * - `pinned`: a supplied build: it carries `dist/distribution.json`, or its version is a pre-release.
 * - `local`: a copy inside a project's `node_modules` or the `npx` cache, which its own package manager replaces.
 *
 * npm keeps no record of where a global package came from, so a tarball installed by hand looks like `global` here. The
 * registry settles it (update/check.ts): a version it does not have was never published, and that build is left alone.
 */
import { msg } from '../i18n';
import type { Runtime, SelfInstall } from '../runtime';
import { VERSION } from '../version';
import { parseVersion } from './semver';

export const PACKAGE_NAME = 'popost';

export type InstallKind =
  | { readonly kind: 'global'; readonly root: string; readonly prefix: string; readonly install: SelfInstall }
  | { readonly kind: 'host' | 'source' | 'pinned' | 'local'; readonly root?: string; readonly reason: string };

const exists = async (rt: Runtime, file: string): Promise<boolean> => {
  try {
    return (await rt.fs.stat(file)) !== null;
  } catch {
    return false;
  }
};

export const installKind = async (rt: Runtime): Promise<InstallKind> => {
  const install = rt.install;
  if (rt.editorHost || !install || !rt.processes || !rt.programs || rt.homeDir === undefined)
    return { kind: 'host', reason: msg('popost runs inside a host here, and the host supplies its version', '这里的 popost 运行在宿主里，版本由宿主提供') };
  const root = install.packageRoot;
  const modules = rt.path.dirname(root);
  if (rt.path.basename(root) !== PACKAGE_NAME || rt.path.basename(modules) !== 'node_modules')
    return { kind: 'source', root, reason: msg(`${root} is a source checkout or a linked build, not an npm installation: update it with git and npm run build:skill`, `${root} 是源码目录或链接的构建，不是 npm 安装：请用 git 和 npm run build:skill 更新`) };
  if (await exists(rt, rt.path.join(root, 'dist', 'distribution.json')))
    return { kind: 'pinned', root, reason: msg('this is a supplied build tied to its own site; it is replaced by the build that follows it, not by a registry release', '这是随附的固定版本，绑定了自己的站点；只由后续提供的版本替换，不用 npm 上的发布版替换') };
  if (parseVersion(VERSION)?.pre)
    return { kind: 'pinned', root, reason: msg(`${VERSION} is a pre-release build; it is not replaced by a registry release`, `${VERSION} 是预发布版本，不用 npm 上的发布版替换`) };
  // <prefix>/lib/node_modules/popost on Linux and macOS, <prefix>\node_modules\popost on Windows.
  const above = rt.path.dirname(modules);
  const windows = rt.platform === 'win32';
  const prefix = windows ? above : rt.path.dirname(above);
  if ((!windows && rt.path.basename(above) !== 'lib') || (await exists(rt, rt.path.join(above, 'package.json'))))
    return { kind: 'local', root, reason: msg(`${root} is inside a project or the npx cache, not the global npm directory: update it where it was installed (npx popost@latest always runs the newest)`, `${root} 在某个工程或 npx 缓存里，不是 npm 全局目录：请在安装它的地方更新（npx popost@latest 总是运行最新版）`) };
  return { kind: 'global', root, prefix, install };
};

/** The directories npm replaces entries in when it installs a global package. */
export const globalWriteDirs = (rt: Runtime, target: Extract<InstallKind, { kind: 'global' }>): string[] => {
  const modules = rt.path.dirname(target.root);
  return rt.platform === 'win32' ? [modules, target.prefix] : [modules, rt.path.join(target.prefix, 'bin')];
};
