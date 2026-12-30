/**
 * `popost video voice isolate`: isolates clean vocals from a user-supplied video or audio recording with background
 * music via popost.ai's /sound-separations endpoint, writing a frame-aligned 24 kHz mono WAV inside the project.
 * Quotes first (exit code 3), pays once within --max-credits, and reuses the receipt on repeat runs.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readJson, sha256 } from '../../src/core/util';
import { createDiskRuntime, type DiskRuntime } from '../../src/testing/disk';
import { runCli } from '../../src/testing/memory';
import { hasFfmpeg, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { ENV, fakePlatform, type FakeOptions } from './hosted-fake';

const made: DiskRuntime[] = [];
afterAll(async () => void (await Promise.all(made.map((d) => d.cleanup()))));
const probeDisk = await createDiskRuntime();
made.push(probeDisk);
const ffmpeg = await hasFfmpeg(probeDisk);

const OUT = 'assets/voices/local-vocals.wav';

const setup = async (o: FakeOptions = {}) => {
  const tone = async (rt: DiskRuntime, hz: number, seconds: number): Promise<Uint8Array> => {
    const file = rt.path.join(rt.dir, hz + '.wav');
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${seconds}`, '-af', 'pan=stereo|c0=c0|c1=c0', '-ar', '48000', '-c:a', 'pcm_s16le', file]);
    return rt.fs.readFile(file);
  };
  const voice = await tone(probeDisk, 300, 4), music = await tone(probeDisk, 2000, 4);
  const platform = fakePlatform({ balance: 500, separation: { voice_effects: voice, music }, ...o });
  let t = Date.UTC(2026, 11, 30);
  const rt = await createDiskRuntime({ env: ENV, fetchHandler: platform.handler, now: () => new Date(t), sleep: async (ms) => void (t += ms) });
  made.push(rt);
  const at = (f: string): string => rt.path.join(rt.dir, 'p', f);
  const input = rt.path.join(rt.dir, 'user-local.mp4');
  await rt.fs.mkdir(at('assets'));
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=2000:duration=4',
    '-filter_complex', '[1:a][2:a]amix=inputs=2:normalize=0[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input]);
  const run = (...more: string[]) => runCli(rt, ['video', 'voice', 'isolate', at(''), '--file', input, '--out', OUT, ...more]);
  const paths = () => platform.paths().filter((p) => p.includes('/sound-separations'));
  return { rt, platform, at, input, run, paths };
};

const level = async (rt: DiskRuntime, file: string, hz: number): Promise<number> => {
  const r = await runFfmpegOk(rt, ['-i', file, '-vn', '-af', `bandpass=f=${hz}:width_type=h:w=80,bandpass=f=${hz}:width_type=h:w=80,volumedetect`, '-f', 'null', '-']);
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)?.[1]);
};

describe.skipIf(!ffmpeg)('popost video voice isolate', () => {
  it('quotes without charging first, isolates clean vocals on --confirm, and reuses the paid result', async () => {
    const { rt, platform, at, input, run, paths } = await setup({ separationReads: 1 });
    expect((await run()).code).toBe(3);
    expect(rt.json()).toMatchObject({ ok: false, confirm: { credits: 5, balance: 500, items: [{ kind: 'separation', credits: 5 }] } });
    expect(platform.account.charged).toBe(0);
    expect(await rt.fs.stat(at(OUT))).toBeFalsy();

    expect((await run('--confirm', '--max-credits', '4')).code).toBe(3);
    expect(platform.account.charged).toBe(0);

    expect((await run('--confirm', '--max-credits', '10')).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, file: OUT, from: 'user-local.mp4', chargedCredits: 5, musicRemoved: true });
    expect(platform.account.charged).toBe(5);
    const out = at(OUT);
    expect((await level(rt, input, 2000)) - (await level(rt, out, 2000))).toBeGreaterThan(20);
    expect(Math.abs((await level(rt, input, 300)) - (await level(rt, out, 300)))).toBeLessThan(3);
    expect(await readJson(rt, out + '.isolate.json')).toMatchObject({ chargedCredits: 5, audioSha256: sha256(await rt.fs.readFile(out)), musicRemoved: true });

    const beforeCalls = paths().length;
    expect((await run('--confirm', '--max-credits', '10')).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, file: OUT, chargedCredits: 0, kept: true });
    expect(paths().length).toBe(beforeCalls);
    expect(platform.account.charged).toBe(5);
  }, 60_000);
});
