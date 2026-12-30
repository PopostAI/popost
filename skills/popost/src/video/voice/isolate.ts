/**
 * Clean vocal isolation for user-supplied recordings (`popost video voice isolate`): a user often supplies a local
 * video or voice recording that has loud background music. Cutting a native voice reference directly from a track with
 * loud music gives the video model a noisy, music-heavy sample and makes it revert to a generic default voice.
 *
 * This module runs popost.ai's sound separation (`POST /sound-separations`) on a user-supplied audio or video file and
 * writes a clean, frame-aligned 24 kHz mono 16-bit PCM WAV with music removed (`voice` track when present, otherwise
 * non-music `voice_effects`). Timestamps match the original file 1:1 so per-speaker slices can be cut directly from it
 * with `popost video voice add` / `popost video voice sample`.
 *
 * One source file (its bytes) is one order: `<out>.isolate.json` records the job and hashes so running the same command
 * again never pays twice.
 */
import { readJson, sha256 } from '../../core/util';
import { AmbiguousSubmitError, PopostApiError } from '../../providers/errors';
import { projectTask } from '../../providers/task';
import { sleep } from '../../providers/time';
import type { Runtime } from '../../runtime';
import { withTempDir } from '../host';
import { operationKeyOf, quoteSoundSeparation, readSoundSeparation, runSoundSeparation, startSoundSeparation, uploadWav, type SeparatedTrack, type SoundSeparation } from '../hosted-api';
import { probe, runFfmpeg, runFfmpegOk } from '../media/ffmpeg';
import { MAX_SECONDS, MIN_SECONDS, SeparationRefused, SeparationUnavailable } from '../music/separate';
import { downloadPaid } from '../paid-download';
import { POLL_MS, waitAfter } from '../speech/hosted';
import { ToolError } from '../tool';
import type { PriceItem, Wallet } from '../wallet';

const MAX_TRACK_BYTES = 150 * 1024 * 1024;
const WAIT_LIMIT_MS = 20 * 60_000;
const PROGRESS_MS = 30_000;
const VOICE_RATE = 24000;

const HINT = 'Run the same command again: the same recording reuses the same job.';
const AGAIN = 'Run the same command again: the isolation is paid for and is downloaded again without a new charge.';
const UNAVAILABLE = 'popost.ai could not isolate vocals from this recording (the service is not available now); nothing was charged. Run the same command again later, or use a cleaner recording without background music.';

export interface IsolateOrder {
  /** The project directory. */
  dir: string;
  /** The user-supplied audio or video file (absolute path). */
  file: string;
  /** Output WAV path inside the project (relative to dir). */
  out: string;
}

export interface IsolateSource { sha256: string; seconds: number }

interface Receipt {
  version: 1;
  tool: 'popost-hosted-voice-isolation';
  source: string;
  sourceSha256: string;
  operationKey: string;
  id?: string;
  chargedCredits?: number;
  audioSha256?: string;
  musicRemoved?: boolean;
  failed: string[];
}

const full = (rt: Runtime, o: Pick<IsolateOrder, 'dir'>, file: string): string => rt.path.resolve(o.dir, file);
const receiptFile = (out: string): string => out + '.isolate.json';

/** Probes the user's audio/video file; SeparationRefused when it has no audio or is outside 2..360 s. */
export const readIsolateSource = async (rt: Runtime, o: IsolateOrder): Promise<IsolateSource> => {
  const p = await probe(rt, o.file);
  if (!p.hasAudio) throw new SeparationRefused(rt.path.basename(o.file) + ' has no audio stream to isolate vocals from.');
  if (p.duration < MIN_SECONDS || p.duration > MAX_SECONDS) {
    throw new SeparationRefused(rt.path.basename(o.file) + ' is ' + p.duration.toFixed(1) + ' s long; popost.ai separates sounds of ' + MIN_SECONDS + ' to ' + MAX_SECONDS + ' s.');
  }
  return { sha256: sha256(await rt.fs.readFile(o.file)), seconds: p.duration };
};

const receiptOf = async (rt: Runtime, o: IsolateOrder, source: IsolateSource): Promise<Receipt> => {
  const scope = (rt.project ? (await projectTask(rt, rt.project, true).catch(() => undefined))?.id : undefined) ?? full(rt, o, o.out);
  const operationKey = operationKeyOf({ voiceIsolate: scope, source: source.sha256 });
  const fresh: Receipt = { version: 1, tool: 'popost-hosted-voice-isolation', source: rt.path.basename(o.file), sourceSha256: source.sha256, operationKey, failed: [] };
  const kept = await readJson<Partial<Receipt>>(rt, receiptFile(full(rt, o, o.out))).catch(() => undefined);
  if (!kept || kept.operationKey !== operationKey) return fresh;
  return {
    ...fresh,
    ...(typeof kept.id === 'string' ? { id: kept.id } : {}),
    ...(typeof kept.chargedCredits === 'number' ? { chargedCredits: kept.chargedCredits } : {}),
    ...(typeof kept.audioSha256 === 'string' ? { audioSha256: kept.audioSha256 } : {}),
    ...(typeof kept.musicRemoved === 'boolean' ? { musicRemoved: kept.musicRemoved } : {}),
    failed: Array.isArray(kept.failed) ? kept.failed.filter((f): f is string => typeof f === 'string') : [],
  };
};

const keep = async (rt: Runtime, o: IsolateOrder, receipt: Receipt): Promise<void> => {
  const out = full(rt, o, o.out);
  await rt.fs.mkdir(rt.path.dirname(out));
  await rt.fs.writeFile(receiptFile(out), JSON.stringify(receipt, null, 2) + '\n');
};

const nextKey = (r: Receipt): string => {
  const last = r.failed[r.failed.length - 1];
  return last === undefined ? r.operationKey : operationKeyOf({ voiceIsolate: r.operationKey, after: last });
};

const quoted = (rt: Runtime, seconds: number): Promise<number> =>
  quoteSoundSeparation(rt, seconds).catch((e: unknown) => {
    if (e instanceof PopostApiError && e.code === 'UPSTREAM_ERROR' && (e.status === 503 || e.status === undefined)) throw new SeparationUnavailable();
    if (e instanceof PopostApiError && (e.code === 'NOT_FOUND' || e.status === 404)) throw new SeparationUnavailable();
    throw e;
  });

/** Free quote of isolating vocals from `o.file`; empty when already paid for. */
export const isolatePrice = async (rt: Runtime, o: IsolateOrder, source: IsolateSource): Promise<PriceItem[]> =>
  (await receiptOf(rt, o, source)).id ? [] : [{ kind: 'separation', what: 'isolate vocals from ' + rt.path.basename(o.file), credits: await quoted(rt, source.seconds), seconds: Math.round(source.seconds * 100) / 100 }];

const over = (rt: Runtime, o: IsolateOrder, r: Receipt, id: string): Promise<void> => {
  const { id: _id, chargedCredits: _credits, audioSha256: _audio, musicRemoved: _music, ...order } = r;
  return keep(rt, o, { ...order, failed: [...r.failed, id] });
};

const failed = async (rt: Runtime, o: IsolateOrder, r: Receipt, id: string, failure: string | null): Promise<never> => {
  await over(rt, o, r, id);
  throw new ToolError(failure === 'rejected' ? 'popost.ai refused the sound of this recording; nothing was charged.' : UNAVAILABLE);
};

const paidJob = async (rt: Runtime, o: IsolateOrder, r: Receipt, id: string): Promise<SoundSeparation> => {
  try {
    return await readSoundSeparation(rt, id);
  } catch (e) {
    if (!(e instanceof PopostApiError && (e.code === 'NOT_FOUND' || e.status === 404))) throw e;
    await over(rt, o, r, id);
    throw new ToolError('popost.ai no longer keeps the isolated vocal track for this recording, and ' + o.out + ' is not there as it was written. Nothing was charged. Run the same command again to quote a new isolation.');
  }
};

/** 48 kHz stereo 16-bit PCM WAV as expected by /sound-separations, preserving mono level and exact start timestamp. */
const soundOf = (rt: Runtime, file: string): Promise<Uint8Array> =>
  withTempDir(rt, 'popost-voice-isolate-', async (temp) => {
    const wav = rt.path.join(temp, 'sound.wav');
    const mono = /Audio: [^\n]*\bmono\b/.test((await runFfmpeg(rt, ['-i', file])).stderr);
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-i', file, '-map', '0:a:0', '-vn', '-af', (mono ? 'pan=stereo|c0=c0|c1=c0,' : '') + 'aresample=async=1:first_pts=0', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-map_metadata', '-1', wav]);
    return rt.fs.readFile(wav);
  });

const ordered = async (rt: Runtime, o: IsolateOrder, source: IsolateSource, receipt: Receipt, wallet: Wallet): Promise<SoundSeparation> => {
  wallet.check(await quoted(rt, source.seconds), 'Isolating vocals from ' + rt.path.basename(o.file) + ' with popost.ai');
  const wav = await soundOf(rt, o.file);
  const job = await startSoundSeparation(rt, { operationKey: nextKey(receipt), sizeBytes: wav.length });
  if (job.uploadUrl) await uploadWav(rt, job.uploadUrl, wav, 'the sound of ' + rt.path.basename(o.file));
  try {
    return await runSoundSeparation(rt, job.id, wallet.left, HINT);
  } catch (e) {
    if (e instanceof AmbiguousSubmitError) throw new ToolError(e.message);
    if (e instanceof PopostApiError && e.code === 'CONTENT_REJECTED') return failed(rt, o, receipt, job.id, 'rejected');
    if (e instanceof PopostApiError && e.code === 'UPSTREAM_ERROR' && e.status !== 503) return failed(rt, o, receipt, job.id, null);
    if (e instanceof PopostApiError && e.code === 'UPSTREAM_ERROR') throw new ToolError(UNAVAILABLE);
    throw e;
  }
};

const untilDone = async (rt: Runtime, job: SoundSeparation): Promise<SoundSeparation> => {
  const started = rt.now().getTime();
  let last = job, said = started, failures = 0, pause = POLL_MS;
  while (last.state === 'running') {
    const now = rt.now().getTime();
    if (now - started >= WAIT_LIMIT_MS) throw new ToolError('popost.ai is still isolating vocals after 20 min; run the same command again later: it waits for the same job, without a new charge.');
    if (now - said >= PROGRESS_MS) {
      rt.stderr('popost.ai is isolating vocals (' + Math.round((now - started) / 1000) + ' s so far)\n');
      said = now;
    }
    await sleep(rt, pause);
    try {
      last = await readSoundSeparation(rt, job.id);
      failures = 0;
      pause = POLL_MS;
    } catch (e) {
      if (!(e instanceof PopostApiError && e.code === 'RATE_LIMITED')) failures += 1;
      const wait = waitAfter(e, failures);
      if (wait === undefined) throw e;
      pause = wait;
    }
  }
  return last;
};

const isWav = (b: Uint8Array): boolean => b.length > 44 && new TextDecoder('latin1').decode(b.slice(0, 4)) === 'RIFF' && new TextDecoder('latin1').decode(b.slice(8, 12)) === 'WAVE';

/** Picks pure voice tracks when separated, otherwise falls back to non-music voice_effects (never music or effects alone). */
const pickVocalTracks = (tracks: readonly SeparatedTrack[]): SeparatedTrack[] => {
  const pureVoice = tracks.filter((t) => t.kind === 'voice');
  if (pureVoice.length) return pureVoice;
  return tracks.filter((t) => t.kind === 'voice_effects');
};

/** Downloads the vocal stem(s) and writes a clean 24 kHz mono 16-bit PCM WAV at `out`. */
const writeVocalWav = (rt: Runtime, out: string, tracks: readonly SeparatedTrack[]): Promise<void> =>
  withTempDir(rt, 'popost-voice-isolate-', async (temp) => {
    const files: string[] = [];
    for (const [i, t] of tracks.entries()) {
      const bytes = await downloadPaid(rt, t.audioUrl, { what: 'the isolated vocal track', again: AGAIN, maxBytes: MAX_TRACK_BYTES });
      if (!isWav(bytes)) throw new ToolError('popost.ai did not return a WAV for the isolated vocal track. ' + AGAIN);
      const file = rt.path.join(temp, 'stem-' + i + '.wav');
      await rt.fs.writeFile(file, bytes);
      files.push(file);
    }
    const made = rt.path.join(temp, 'vocals.wav');
    const mix = files.length === 1
      ? ['-i', files[0]!, '-map', '0:a:0']
      : [...files.flatMap((f) => ['-i', f]), '-filter_complex', files.map((_, i) => '[' + i + ':a:0]').join('') + 'amix=inputs=' + files.length + ':normalize=0[a]', '-map', '[a]'];
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', ...mix, '-vn', '-ac', '1', '-ar', String(VOICE_RATE), '-c:a', 'pcm_s16le', '-map_metadata', '-1', made]);
    await rt.fs.mkdir(rt.path.dirname(out));
    await rt.fs.writeFile(out, await rt.fs.readFile(made));
  });

export interface IsolatedVocals {
  chargedCredits: number;
  musicRemoved: boolean;
  kept?: true;
}

/** Isolates clean vocals from a user-supplied recording into `o.out` (24 kHz mono PCM WAV). Idempotent: never pays twice. */
export const isolateVocals = async (rt: Runtime, o: IsolateOrder, source: IsolateSource, wallet: Wallet): Promise<IsolatedVocals> => {
  const kept = await receiptOf(rt, o, source), out = full(rt, o, o.out);
  const paidBefore = kept.id !== undefined;
  if (paidBefore && kept.audioSha256 && (await rt.fs.readFile(out).then((b) => sha256(b) === kept.audioSha256, () => false))) {
    return { chargedCredits: 0, musicRemoved: kept.musicRemoved ?? true, kept: true };
  }
  const first = kept.id !== undefined ? await paidJob(rt, o, kept, kept.id) : await ordered(rt, o, source, kept, wallet);
  const receipt: Receipt = { ...kept, id: first.id };
  const charged = paidBefore || first.state === 'failed' ? 0 : first.chargedCredits;
  if (!paidBefore && first.state !== 'failed') {
    await keep(rt, o, receipt);
    wallet.pay(charged);
  }
  const job = await untilDone(rt, first);
  if (job.state === 'failed') {
    if (!paidBefore) wallet.refund(charged);
    return failed(rt, o, kept, job.id, job.failure);
  }
  if (job.state !== 'ready') throw new ToolError('The popost.ai job is ' + (job.state || 'not ready') + '; run the same command again.');
  const vocals = pickVocalTracks(job.tracks);
  if (!vocals.length) throw new ToolError('No speech or vocal track was found in ' + rt.path.basename(o.file) + '; supply a recording where the speaker talks clearly.');
  const musicRemoved = job.tracks.some((t) => t.kind === 'music');
  await writeVocalWav(rt, out, vocals);
  await keep(rt, o, { ...receipt, chargedCredits: job.chargedCredits, audioSha256: sha256(await rt.fs.readFile(out)), musicRemoved });
  return { chargedCredits: charged, musicRemoved, ...(paidBefore ? { kept: true as const } : {}) };
};
