/** `popost update`: npm installs the newest package, the NEW package's `popost install` refreshes the Skill copies. */
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/version';
import { HOME, NEWER_MAJOR, NEWER_PATCH, NODE, NPM_CLI, PREFIX, ROOT, STATE, machine, type Machine } from './update-helpers';

const NPM = [NODE, NPM_CLI, 'install', '-g', '--prefix', PREFIX, 'popost@latest', '--no-fund', '--no-audit', '--loglevel=error'];
const INSTALL = [NODE, `${ROOT}/dist/cli.js`, 'install'];
const REPORT = { ok: true, version: NEWER_PATCH, dryRun: false, installed: [{ agent: 'claude-code', skillDir: `${HOME}/.claude/skills/popost`, status: 'updated', previousVersion: VERSION, files: 3 }], skipped: [], next: 'a long text about how to use popost' };
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

/** npm puts `version` on disk; the new package's install reports `report`. */
const working = (m: Machine, version = NEWER_PATCH, report: unknown = REPORT) => {
  m.programs.run = async (argv) => {
    if (argv.includes('install') && argv.includes('-g')) {
      await m.rt.fs.writeFile(`${ROOT}/package.json`, JSON.stringify({ name: 'popost', version, files: [] }));
      return { code: 0 };
    }
    return { code: 0, stdout: bytes(report) };
  };
};

describe('popost update --check', () => {
  it('compares the running version with the published one and changes nothing', async () => {
    const m = machine({ latest: NEWER_PATCH });
    const r = await m.cli('update', '--check');
    expect(r.code).toBe(0);
    expect(m.rt.json()).toEqual({ ok: true, current: VERSION, latest: NEWER_PATCH, updateAvailable: true, install: 'global', canUpdate: true, command: 'popost update', auto: { enabled: true } });
    expect(m.programs.calls).toEqual([]);
    expect(m.spawned).toEqual([]);
    for (const name of ['check.json', 'attempt.json', 'settings.json', 'update.lock']) expect(await m.state(name)).toBeNull();
  });
  it('says so when this is the newest, and marks a major version', async () => {
    const same = machine();
    await same.cli('update', '--check');
    expect(same.rt.json()).toMatchObject({ ok: true, current: VERSION, latest: VERSION, updateAvailable: false });
    const major = machine({ latest: NEWER_MAJOR });
    await major.cli('update', '--check');
    expect(major.rt.json()).toMatchObject({ updateAvailable: true, major: true });
  });
  it('reports the versions for a source checkout too, and that it cannot be updated', async () => {
    const m = machine({ latest: NEWER_PATCH, root: '/home/u/code/popost/skills/popost' });
    expect((await m.cli('update', '--check')).code).toBe(0);
    expect(m.rt.json()).toMatchObject({ ok: true, latest: NEWER_PATCH, install: 'source', canUpdate: false });
    expect(m.rt.json().reason).toContain('source checkout');
    expect(m.rt.json()).not.toHaveProperty('command');
  });
  it('fails clearly when the registry cannot be asked', async () => {
    const m = machine({ latest: new Error('getaddrinfo ENOTFOUND') });
    expect((await m.cli('update', '--check')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, current: VERSION });
    expect(m.rt.json().error).toContain('https://registry.npmjs.org');
  });
});

describe('popost update --dry-run', () => {
  it('shows the two commands and runs neither', async () => {
    const m = machine({ latest: NEWER_PATCH });
    expect((await m.cli('update', '--dry-run')).code).toBe(0);
    expect(m.rt.json()).toEqual({ ok: true, dryRun: true, current: VERSION, latest: NEWER_PATCH, updateAvailable: true, prefix: PREFIX, wouldRun: [NPM, INSTALL] });
    expect(m.programs.calls).toEqual([]);
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });
  it('uses the npm on PATH when the running Node has none beside it', async () => {
    const m = machine({ latest: NEWER_PATCH });
    await m.rt.fs.rm(NPM_CLI);
    await m.cli('update', '--dry-run');
    expect((m.rt.json().wouldRun as string[][])[0]!.slice(0, 3)).toEqual(['npm', 'install', '-g']);
  });
});

describe('popost update', () => {
  it('installs with npm, then runs the new package\'s install, and reports both versions', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m);
    const r = await m.cli('update');
    expect(r.code).toBe(0);
    expect(m.programs.calls).toEqual([NPM, INSTALL]);
    const { next: _next, ...report } = REPORT;
    expect(m.rt.json()).toEqual({ ok: true, previous: VERSION, version: NEWER_PATCH, updated: true, install: report, next: 'Restart the agent or start a new chat if it does not see the new Skill.' });
    expect(JSON.parse(r.stdout)).toEqual(m.rt.json()); // one JSON document
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });

  it('installs only the package popost, whatever the registry answer names', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m);
    await m.cli('update');
    const line = m.programs.calls.flat().join(' ');
    expect(line).not.toContain('evil.example');
    expect(m.programs.calls[0]!.filter((a) => a.startsWith('popost'))).toEqual(['popost@latest']);
  });

  it('skips npm when this is already the newest, and still makes the Skill copies match', async () => {
    const m = machine();
    working(m, VERSION, { ...REPORT, version: VERSION });
    expect((await m.cli('update')).code).toBe(0);
    expect(m.programs.calls).toEqual([INSTALL]);
    expect(m.rt.json()).toMatchObject({ ok: true, previous: VERSION, version: VERSION, updated: false });
  });

  it('lets npm decide when the registry cannot be asked from here (a proxy only npm knows)', async () => {
    const m = machine({ latest: new Error('offline') });
    working(m);
    expect((await m.cli('update')).code).toBe(0);
    expect(m.programs.calls).toEqual([NPM, INSTALL]);
  });

  it('reports an npm failure with the manual commands, and does not run install', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.programs.run = () => ({ code: 243, stderr: 'npm ERR! code EACCES\nnpm ERR! syscall rename\nnpm ERR! path /usr/local/lib/node_modules/popost\n' });
    expect((await m.cli('update')).code).toBe(1);
    expect(m.programs.calls).toEqual([NPM]);
    const out = m.rt.json();
    expect(out).toMatchObject({ ok: false, current: VERSION, manual: 'npm install -g popost@latest && popost install' });
    expect(out.error).toContain('cannot be written by this user');
    expect(out.error).toContain('EACCES');
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });

  it('says that npm is missing', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.programs.run = () => {
      throw Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' });
    };
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('npm was not found');
    expect(m.rt.json().manual).toBe('npm install -g popost@latest && popost install');
  });

  it('says what to run when the command line was updated and the Skill copies were not', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH, { ok: false, error: 'the Skill could not be installed', failed: [{ agent: 'claude-code', error: 'EACCES' }] });
    m.programs.run = ((inner) => async (argv: readonly string[]) => ({ ...(await inner(argv)), ...(argv.includes('-g') ? {} : { code: 1 }) }))(m.programs.run);
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, previous: VERSION, version: NEWER_PATCH, updated: true, manual: 'popost install' });
    expect(m.rt.json().error).toContain(`popost ${NEWER_PATCH} is installed`);
    expect(m.rt.json().error).toContain('run: popost install');
  });

  it('does not run beside another update', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.alive.add(777);
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('another popost update is running (process 777)');
    expect(m.programs.calls).toEqual([]);
    expect(await m.state('update.lock')).toMatchObject({ pid: 777 });
  });

  it('replaces the lock of a process that is gone', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m);
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(0);
  });

  it.each([
    ['a source checkout', { root: '/home/u/code/popost/skills/popost' }, 'source', 'source checkout'],
    ['a supplied build', { files: { [`${ROOT}/dist/distribution.json`]: '{"origin":"https://example.test"}' } }, 'pinned', 'supplied build'],
    ['a copy inside a project', { root: '/home/u/project/node_modules/popost' }, 'local', 'inside a project'],
    ['a host', { host: true }, 'host', 'inside a host'],
  ])('refuses for %s, with the reason, also as a dry run', async (_name, options, kind, text) => {
    for (const flags of [[], ['--dry-run']]) {
      const m = machine({ ...options, latest: NEWER_PATCH });
      expect((await m.cli('update', ...flags)).code).toBe(1);
      expect(m.rt.json()).toMatchObject({ ok: false, install: kind, current: VERSION });
      expect(m.rt.json().error).toContain(text);
      expect(m.programs.calls).toEqual([]);
    }
  });

  it('refuses for a global copy whose version was never published (a tarball installed by hand)', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.registry.published.clear();
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, install: 'pinned' });
    expect(m.rt.json().error).toContain('not a version on the npm registry');
    expect(m.programs.calls).toEqual([]);
  });

  it('does not check or announce anything about itself', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m);
    const r = await m.cli('update');
    expect(r.stderr).toBe('');
    expect(m.rt.json()).not.toHaveProperty('update');
    expect(await m.state('check.json')).toBeNull();
  });
});
