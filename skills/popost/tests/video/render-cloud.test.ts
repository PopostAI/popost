/**
 * A video syncs at its final output, with no Studio open: `popost video render` and the sync behind it, against a fake
 * popost.ai. The project is built and rendered for real, so these need ffmpeg (and Chrome for the render); without them
 * they skip.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDiskRuntime, hasChrome, type DiskRuntime } from '../../src/testing/disk';
import { runCli, type FetchHandler } from '../../src/testing/memory';
import { hasFfmpeg } from '../../src/video/media/ffmpeg';
import { syncVideoProject } from '../../src/video/preview/cloud';
import type { Project } from '../../src/video/types';
import { tinyPng, type Json } from '../image-helpers';

const probe = await createDiskRuntime();
const ffmpeg = await hasFfmpeg(probe);
await probe.cleanup();

const KEY = 'video-test-key-DO-NOT-LEAK';
const ME = { user: { id: 'u1', name: 'Tester' } };
const WEB = 'https://stub.popost.test/zh/workspace/projects/saved-video';
const VIDEO: Project = {
  version: 1,
  canvas: { width: 180, height: 320, fps: 30 },
  materials: [{ id: 'card', kind: 'image', file: 'assets/card.png' }],
  segments: [{ id: 'a', frames: 12, base: { color: '#102040' } }],
  tracks: [],
};

interface Platform {
  me: Json;
  /** Replaces the answer of POST /projects/sync. */
  syncReply: (() => Response) | null;
  readonly syncs: Json[];
  readonly uploads: Json[];
  puts: number;
  requests: number;
}

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

/** A project directory `P` on disk, and a runtime whose network is the fake platform. */
const scene = async (env: Record<string, string> = { POPOST_API_KEY: KEY }): Promise<{ rt: DiskRuntime; platform: Platform }> => {
  const platform: Platform = { me: { ...ME, cloudSync: { enabled: true } }, syncReply: null, syncs: [], uploads: [], puts: 0, requests: 0 };
  const fetchHandler: FetchHandler = async (request) => {
    platform.requests += 1;
    const url = new URL(request.url);
    const fail = (status: number, code: string) => Response.json({ success: false, data: null, error: { code, message: 'stub' } }, { status });
    if (url.pathname.startsWith('/storage/')) {
      platform.puts += 1;
      return new Response('', { status: 200 });
    }
    if (url.pathname.endsWith('/me')) return platform.me ? Response.json({ success: true, data: platform.me }) : fail(404, 'NOT_FOUND');
    const body = (await request.json()) as Json;
    if (url.pathname.endsWith('/uploads')) {
      platform.uploads.push(body);
      return Response.json({ success: true, data: { uploadId: 'file-upload', uploadUrl: 'https://stub.popost.test/storage/file-upload', headers: {} } });
    }
    if (url.pathname.endsWith('/projects/sync')) {
      if (platform.me?.cloudSync?.enabled === false) return fail(409, 'CLOUD_SYNC_OFF');
      if (platform.syncReply) return platform.syncReply();
      platform.syncs.push(body);
      return Response.json({ success: true, data: { deckId: 'saved-video', webUrl: WEB, assetsUrl: 'https://stub.popost.test/zh/assets', version: platform.syncs.length } });
    }
    throw new Error('unexpected request ' + url.pathname);
  };
  const rt = await createDiskRuntime({ env: { POPOST_BASE_URL: 'https://stub.popost.test/api/open/v1', ...env }, fetchHandler });
  cleanups.push(() => rt.cleanup());
  await mkdir(path.join(rt.dir, 'P', 'assets'), { recursive: true });
  await writeFile(path.join(rt.dir, 'P', 'video.json'), JSON.stringify(VIDEO));
  await writeFile(path.join(rt.dir, 'P', 'assets', 'card.png'), tinyPng());
  return { rt, platform };
};

describe.skipIf(!ffmpeg)('the video project syncs without the Studio', () => {
  it('connected and on: video.json and the files it names are in the account; unchanged, nothing is sent again', async () => {
    const { rt, platform } = await scene();
    expect(await syncVideoProject(rt, 'P', 'zh')).toEqual({ state: 'saved', webUrl: WEB });
    expect(platform.syncs).toHaveLength(1);
    expect(platform.syncs[0].video).toMatchObject({ source: VIDEO, files: [{ path: 'assets/card.png', uploadId: 'file-upload' }] });
    expect(platform.syncs[0].locale).toBe('zh');
    expect(platform.puts).toBe(1);
    expect(await syncVideoProject(rt, 'P', 'zh')).toEqual({ state: 'saved', webUrl: WEB });
    expect(platform.syncs).toHaveLength(1);
    // a change of the project is sent; the picture is not uploaded again
    await writeFile(path.join(rt.dir, 'P', 'video.json'), JSON.stringify({ ...VIDEO, segments: [{ id: 'a', frames: 12, base: { color: '#e01010' } }] }));
    expect(await syncVideoProject(rt, 'P', 'zh')).toMatchObject({ state: 'saved' });
    expect(platform.syncs).toHaveLength(2);
    expect(platform.puts).toBe(1);
    expect(await readFile(path.join(rt.dir, 'P', '.studio', 'cloud.json'), 'utf8')).not.toContain(KEY);
  });

  it('a failed sync is an answer, never an exception', async () => {
    const { rt, platform } = await scene();
    platform.syncReply = () => Response.json({ success: false, data: null, error: { code: 'STORAGE_FULL', message: 'full' } }, { status: 403 });
    expect(await syncVideoProject(rt, 'P', 'en')).toMatchObject({ state: 'failed', error: { code: 'STORAGE_FULL' } });
    // a project that cannot be read is one too
    const broken = await scene();
    await writeFile(path.join(broken.rt.dir, 'P', 'video.json'), '{ not json');
    expect(await syncVideoProject(broken.rt, 'P', 'en')).toMatchObject({ state: 'failed' });
    expect(broken.platform.syncs).toHaveLength(0);
  });

  it('the switch is off: paused and nothing uploaded; a platform from before the switch syncs; no account: no request', async () => {
    const off = await scene();
    off.platform.me = { ...ME, cloudSync: { enabled: false } };
    expect(await syncVideoProject(off.rt, 'P', 'en')).toEqual({ state: 'paused', manageUrl: 'https://stub.popost.test/account/api-keys' });
    expect(off.platform.uploads).toHaveLength(0);
    expect(off.platform.syncs).toHaveLength(0);
    const old = await scene();
    old.platform.me = ME;
    expect(await syncVideoProject(old.rt, 'P', 'en')).toMatchObject({ state: 'saved' });
    const anonymous = await scene({});
    expect(await syncVideoProject(anonymous.rt, 'P', 'en')).toBeUndefined();
    expect(anonymous.platform.requests).toBe(0);
    // a host with its own editor keeps the project itself
    const hosted = await scene();
    expect(await syncVideoProject({ ...hosted.rt, editorHost: { id: 'web', present: async () => ({}) } }, 'P', 'en')).toBeUndefined();
    expect(hosted.platform.requests).toBe(0);
  });
});

describe.skipIf(!ffmpeg || !hasChrome())('popost video render syncs the project it rendered', () => {
  const render = (rt: DiskRuntime, ...more: string[]) => runCli(rt, ['video', 'render', 'P', '--out', 'final.mp4', '--pages', '1', ...more]);

  it('reports the web address, keeps the MP4 whatever the cloud answers, and sends nothing with --cloud off or no account', async () => {
    const { rt, platform } = await scene();
    const first = await render(rt);
    expect(first.code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, out: 'final.mp4', frames: 12, cloud: { state: 'saved', webUrl: WEB } });
    expect(first.stdout).not.toContain(KEY);
    expect(platform.syncs).toHaveLength(1);

    const before = platform.requests;
    expect((await render(rt, '--cloud', 'off')).code).toBe(0);
    expect(rt.json()).not.toHaveProperty('cloud');
    expect(platform.requests).toBe(before);
    expect((await render(rt, '--cloud', 'maybe')).code).toBe(2);

    // the project changes and the platform refuses it: the render stands, the reason is under cloud
    await writeFile(path.join(rt.dir, 'P', 'video.json'), JSON.stringify({ ...VIDEO, segments: [{ id: 'a', frames: 12, base: { color: '#e01010' } }] }));
    platform.syncReply = () => Response.json({ success: false, data: null, error: { code: 'STORAGE_FULL', message: 'full' } }, { status: 403 });
    expect((await render(rt)).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, out: 'final.mp4', cloud: { state: 'failed', error: { code: 'STORAGE_FULL' } } });

    platform.me = { ...ME, cloudSync: { enabled: false } };
    expect((await render(rt)).code).toBe(0);
    expect(rt.json().cloud).toEqual({ state: 'paused', manageUrl: 'https://stub.popost.test/account/api-keys' });

    const anonymous = await scene({});
    expect((await render(anonymous.rt)).code).toBe(0);
    expect(anonymous.rt.json()).toMatchObject({ ok: true, out: 'final.mp4' });
    expect(anonymous.rt.json()).not.toHaveProperty('cloud');
    expect(anonymous.platform.requests).toBe(0);
  }, 120_000);
});
