/** Audio ownership follows generated clips, not reference speech roles or project-wide narration requests. */
import type { Runtime } from '../runtime';
import { sha256 } from '../core/util';
import type { RetargetPlan } from './retarget/index';
import type { Project } from './types';

const POLICY = 'production/native-audio.json';
const video = (file: string): boolean => /\.(mp4|mov|webm|mkv|m4v)$/i.test(file);
const read = async (rt: Runtime, file: string): Promise<unknown> => {
  const text = await rt.fs.readText(file).catch(() => undefined);
  return text === undefined ? undefined : JSON.parse(text) as unknown;
};
const planned = async (rt: Runtime, dir: string): Promise<string[]> => {
  const raw = await read(rt, rt.path.join(dir, POLICY)) as { version?: number; files?: string[] } | undefined;
  if (!raw) return [];
  if (raw.version !== 1 || !Array.isArray(raw.files) || raw.files.some(f => typeof f !== 'string')) throw new Error('Invalid native audio policy; restore its generated clip list.');
  return raw.files;
};

/** The generated clips of a project, in the order they were first asked for (made or still being made). */
export const generatedClipFiles = (rt: Runtime, dir: string): Promise<string[]> => planned(rt, dir);

/** Persist generation intent before submission, including pending jobs that have no material receipt yet. */
export const recordNativeClips = async (rt: Runtime, dir: string, files: readonly string[]): Promise<void> => {
  const clips = files.filter(video);
  if (!clips.length) return;
  await rt.fs.writeFile(rt.path.join(dir, POLICY), JSON.stringify({ version: 1, files: [...new Set([...await planned(rt, dir), ...clips])] }, null, 2) + '\n');
};

export const generatedClip = async (rt: Runtime, dir: string, file: string): Promise<boolean> => {
  if (!video(file)) return false;
  const full = rt.path.resolve(dir, file);
  if ((await planned(rt, dir)).some(f => rt.path.resolve(dir, f) === full)) return true;
  for (const ext of ['.material.json', '.generation.json', '.speech.json']) if (await rt.fs.stat(full + ext)) return true;
  return false;
};

/** The generated parts of a fill. Non-generated shots retain their existing narration workflow. */
export const nativeShots = async (rt: Runtime, dir: string, fill: RetargetPlan): Promise<Set<number>> => {
  const out = new Set<number>();
  for (const [i, shot] of fill.shots.entries()) {
    const files = [...('footage' in shot ? [shot.footage] : []), ...(shot.items ?? []).flatMap(item => 'video' in item ? [item.video] : [])];
    for (const file of files) if (await generatedClip(rt, dir, file)) out.add(i);
  }
  for (const bed of fill.beds ?? []) if (await generatedClip(rt, dir, bed.footage)) for (let i = bed.shots[0] - 1; i < bed.shots[1]; i++) out.add(i);
  return out;
};

/** Beats overlapping generated pictures cannot be synthesized as a separate narration. */
export const nativeBeats = async (rt: Runtime, dir: string, fill: RetargetPlan, starts: readonly number[], frames: number, beats: readonly { start: number; end: number }[]): Promise<number[]> => {
  const shots = await nativeShots(rt, dir, fill);
  return beats.flatMap((b, i) => [...shots].some(k => b.start < (starts[k + 1] ?? frames) && b.end > (starts[k] ?? 0)) ? [i] : []);
};

/** An upload receipt binds the exception to actual bytes; a music plan or a text request is insufficient. */
export const uploadedSound = async (rt: Runtime, file: string): Promise<boolean> => {
  const receipt = await read(rt, file + '.sound.json') as { source?: string; given?: string; audioSha256?: string; generated?: boolean } | undefined;
  if (receipt?.source !== 'user' || receipt.generated || !receipt.given?.trim() || await rt.fs.stat(file + '.voice.json') || await rt.fs.stat(file + '.music.json')) return false;
  return receipt.audioSha256 === await rt.fs.readFile(file).then(sha256, () => undefined);
};

export const uploadedMusic = async (rt: Runtime, dir: string): Promise<boolean> => {
  const visited = new Set<string>();
  const walk = async (folder: string): Promise<boolean> => {
    if (!(await rt.fs.stat(folder))?.isDirectory) return false;
    const canonical = rt.fs.realpath ? await rt.fs.realpath(folder) : folder;
    if (visited.has(canonical)) return false;
    visited.add(canonical);
    for (const name of await rt.fs.readdir(folder)) {
      const file = rt.path.join(folder, name);
      if (name.endsWith('.sound.json') && await uploadedSound(rt, file.slice(0, -11))) return true;
      if ((await rt.fs.stat(file))?.isDirectory && await walk(file)) return true;
    }
    return false;
  };
  return walk(rt.path.join(dir, 'assets'));
};

/** Unscoped independent services are refused for a wholly generated project, including before clips return. */
export const nativeOnly = async (rt: Runtime, dir: string): Promise<boolean> => {
  const p = await read(rt, rt.path.join(dir, 'video.json')) as Project | undefined;
  if (p?.segments?.length && Array.isArray(p.materials)) {
    let native = false, other = false;
    for (const s of p.segments) {
      const id = s.base && 'material' in s.base ? s.base.material : undefined;
      const file = p.materials.find(m => m.id === id)?.file;
      if (file && await generatedClip(rt, dir, file)) native = true;
      else other = true;
    }
    return native && !other;
  }
  if ((await planned(rt, dir)).length) return true;
  const plan = await read(rt, rt.path.join(dir, 'music-plan.json')) as { clipMusic?: { basis?: string }[] } | undefined;
  return plan?.clipMusic?.some(c => c.basis === 'model-native') ?? false;
};

const nonAiSpeech = new WeakMap<Runtime, number>();
/** Internal scope for already filtered non-AI narration lines; no CLI option bypasses ownership. */
export const withNonAiSpeech = async <T>(rt: Runtime, run: () => Promise<T>): Promise<T> => {
  nonAiSpeech.set(rt, (nonAiSpeech.get(rt) ?? 0) + 1);
  try { return await run(); } finally { nonAiSpeech.set(rt, (nonAiSpeech.get(rt) ?? 1) - 1); }
};
export const assertSeparateAudio = async (rt: Runtime, dir: string | undefined, service: 'speech' | 'music' = 'speech'): Promise<void> => {
  if (service === 'speech' && (nonAiSpeech.get(rt) ?? 0) > 0) return;
  if (dir && await nativeOnly(rt, dir)) throw new Error('AI video clips generate their own speech and music. Do not call TTS or the standalone music service. A voice the user uploaded or named is the clips\' voice reference (native speech), and uploaded music is used directly. Narration requests and --voice-asked do not change this route.');
};
