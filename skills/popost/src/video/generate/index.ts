/**
 * Materials that are made, not found: a picture or a clip generated from a prompt. Generation needs a model, which
 * does not live in this package: a Generator is the interface, and POPOST_GEN_CMD names a command that implements it,
 * called as
 *   <command> video|image <request.json> <out-file>
 * with request.json = { "prompt", "seconds"?, "aspect"?, "images"?, "videos"?, "audios"?, "firstFrame"?, "lastFrame"?, "audio"?: false }
 * (references and frames as paths; frames never together with references; "audio": false asks for a clip without a
 * sound track, which a generator may ignore: materials takes the track out of a silent clip that still has one); on
 * success it prints one JSON line, { "credits"?: number }. A command that wants the user to agree to a price first
 * makes nothing, charges nothing, prints { "confirm": { "credits": n, ... } } and exits with 3 (ConfirmNeeded). With
 * POPOST_GEN_NO_WAIT=1 in its environment a command may send the request and return before the file is made: it
 * prints { "pending": { "task"?, "state"?, "chargedCredits"? } } and exits with 4 (StillMaking); the same call later
 * picks the file up, without paying again (a command that does not know POPOST_GEN_NO_WAIT waits, as before). Such a
 * command answers a request with "priceOnly": true the same way whatever budget it has: only the price is wanted. A
 * command that failed may print { "error": { "code", "retryable"?, "reason"?, "refundedCredits"? } } with its non-zero
 * exit code (GenerationFailed, failure.ts): materials then gives refunded credits back to the budget of its call and
 * does not send that request again in the same call.
 * `popost video generate` is such a command on popost.ai (cloud.ts); skills/popost/tools/video/ has examples of tools
 * of your own. Which model runs, at what resolution and under what spending limit is the command's business (and its
 * environment's), never the request's. materials also sets POPOST_GEN_PROJECT (the project: the built-in generator books
 * its charges under the project's task), for a clip POPOST_GEN_FILE and POPOST_GEN_REQUEST (the clip's file, the hash of
 * its request as written), and under --confirm --max-credits N, POPOST_GEN_MAX_CREDITS to what is left of N: the
 * built-in generator holds a clip to the agreement of the project with them (approved.ts); a tool of yours may ignore
 * them. On success the built-in generator prints
 * { "credits", "chargedCredits", "key" }: what the clip cost, what this call charged (0 when it was paid before), and
 * its request key.
 *
 * makeMaterials turns a list of requests into files of a project and writes what each one shows into materials.json,
 * where the plan step reads it. A file that exists is never made again: asking twice costs once.
 */
import type { Runtime } from '../../runtime';
import { programsOf, toolCommand, withTempDir } from '../host';
import { toolEnv } from '../tool';
import { extractFrame } from '../media/decode';
import { probe, runFfmpegOk } from '../media/ffmpeg';
import { clipAmount } from '../measure/index';
import { error, warning } from '../project/check-common';
import type { Problem } from '../types';
import { sha256, sha256File, writeJson } from '../../core/util';
import { requestHash, startPlan, unplannedNext, type UnplannedClip } from './approved';
import { castImages, personPrompt, readCast } from './cast';
import { finalizeSpeech, isVisibleSpeech, speakersOf, speechAudio, speechPrompt, type SentSpeech, type VisibleSpeech } from './speech';
import { coverageProblems, dialogueProblems, isDialogue, noMusic, timedDialogue, type BeatTimes } from './dialogue';
import { pl, readProjectLang, withPromptLang, type PromptPolicy } from '../prompt-lang';
import { readClipRecord } from './approved';
import { voiceProfile, type VoiceProfile } from '../voice/profile';
import { audioSeconds } from '../voice/index';
import { materialReplicationProblems } from '../replication/production';
import { materialReceiptFile, materialSignatures, readMaterialReceipt, type MaterialProvider, type MaterialReceipt } from './provenance';
import { clipMusicExceptions } from '../music/provenance';
import { modeProblems, readModeReceipt, writeModeReceipt, type ClipMusicBasis, type ModeContext, type RecordedException, type SoundMode } from '../sound/modes';
import { VOICE_NAMED } from '../voice/sample';
import { clipSoundOf, speakerSamples, stripSound, type ClipMusicUse } from './clip-sound';
import { castPictureCount, productRequestProblems, receiptFile, withProducts, type ReferenceLimits } from '../product/requests';
import { readProductSheet } from '../product/sheet';
import { failureOf, GenerationFailed, nextAfter, withSound, type Failure } from './failure';
import { fittedList, type FittedPicture } from './picture-fit';

export type GenerateKind = 'video' | 'image';

export interface GenerateRequest {
  prompt: string;
  /** Video: whole seconds. */
  seconds?: number;
  /** "16:9", "9:16", "1:1", another W:H, or "adaptive"; which ones a model takes is the generator's business. */
  aspect?: string;
  /** Reference pictures, as paths the command can read. */
  images?: string[];
  /** Reference clips and sounds, as paths, for a clip; a generator that cannot use them refuses the request. */
  videos?: string[];
  audios?: string[];
  /**
   * The picture the clip starts from, and the one it ends on (a path; lastFrame only with firstFrame). A clip made from
   * frames takes no references: a generator refuses a request that has both, and one whose model takes no frames.
   */
  firstFrame?: string;
  lastFrame?: string;
  /**
   * false: the clip is used without its sound ("sound": "silent"). A generator makes it without a sound track where
   * its model can, at that model's price for it; materials takes the sound out of any clip that still has one.
   */
  audio?: false;
  /**
   * Only the price is wanted: a generator that asks before it charges answers with the price (ConfirmNeeded) and makes
   * nothing, whatever budget it has. Sent only to a generator that has just asked for another clip of the same list.
   */
  priceOnly?: true;
}

/** A price the user has not agreed to: what a generator answers instead of charging, with exit code 3. */
export interface PriceToConfirm {
  credits: number;
  model?: string;
  resolution?: string;
  seconds?: number;
  aspectRatio?: string;
  balance?: number | null;
  /** "unplanned": a paid clip that is not one of the clips the user agreed to; clip says which. */
  reason?: 'unplanned';
  clip?: UnplannedClip;
}

/** Nothing was made or charged: the user has to agree to the price first. */
export class ConfirmNeeded extends Error {
  override name = 'ConfirmNeeded';
  constructor(
    readonly confirm: PriceToConfirm,
    message: string,
  ) {
    super(message);
  }
}

/** The exit code of a generator that asks for the user's agreement to a price. */
export const CONFIRM_EXIT = 3;

/**
 * What a generator says of a request it sent and that is still being made: its task, how it stands, what this call
 * charged, and the pictures it fitted to the model before it sent them (picture-fit.ts).
 */
export interface Pending { task?: string; state?: string; chargedCredits?: number; fitted?: FittedPicture[] }

/** The request was sent and is paid for; the file is still being made. The same call later picks it up without a new charge. */
export class StillMaking extends Error {
  override name = 'StillMaking';
  constructor(
    readonly pending: Pending,
    message: string,
  ) {
    super(message);
  }
}

/** The exit code of a generator that sent the request and returned before the file was made (POPOST_GEN_NO_WAIT=1). */
export const PENDING_EXIT = 4;

/**
 * What a generator says it made: what the file cost and, when it says so, what this call charged, the request key and
 * the pictures it fitted to the model before it sent them.
 */
export interface Made { credits?: number; chargedCredits?: number; key?: string; task?: string; fitted?: FittedPicture[] }

export interface Generator {
  /** Makes one file at out, with `env` added to its environment. Resolves with what it cost, when the command says. */
  make(kind: GenerateKind, request: GenerateRequest, out: string, env?: Readonly<Record<string, string>>): Promise<Made>;
}

/** Runs the generator's words with the arguments of its contract; standard error is kept, as before, to its last 4000 characters. */
const run = async (rt: Runtime, words: string[], args: string[], env: Readonly<Record<string, string>> = {}): Promise<{ code: number; stdout: string; stderr: string }> => {
  const r = await programsOf(rt).run([...words, ...args], { env: { ...toolEnv(rt), ...env }, lowPriority: true }).catch((e: unknown) => {
    throw new Error('The generator could not be started (' + (e instanceof Error ? e.message : String(e)) + '). Check POPOST_GEN_CMD.');
  });
  return { code: r.code, stdout: new TextDecoder().decode(r.stdout).slice(-8000), stderr: r.stderr.slice(-4000) };
};

/** The last line of a generator's standard output as the object it should be; {} when it is not one. */
const lastObject = (stdout: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(stdout.trim().split('\n').pop() ?? '');
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const isPrice = (value: unknown): value is PriceToConfirm => value !== null && typeof value === 'object' && typeof (value as { credits?: unknown }).credits === 'number';
const isPending = (value: unknown): value is Pending => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A pending answer with its fitted pictures as the contract has them, or without them. */
const withFitted = ({ fitted: listed, ...rest }: Pending): Pending => {
  const fitted = fittedList(listed);
  return { ...rest, ...(fitted ? { fitted } : {}) };
};

/** The generator behind POPOST_GEN_CMD, or undefined when it is not set. It runs its command through `rt`. */
export const commandGenerator = (rt: Runtime): Generator | undefined => {
  const words = toolCommand(rt, 'POPOST_GEN_CMD');
  if (!words) return undefined;
  return {
    make: (kind, request, out, env) =>
      withTempDir(rt, 'popost-video-gen-', async (dir) => {
        const file = rt.path.join(dir, 'request.json');
        await rt.fs.writeFile(file, JSON.stringify(request));
        const r = await run(rt, words, [kind, file, out], env);
        const said = lastObject(r.stdout);
        const why = r.stderr.trim().split('\n').slice(-2).join(' | ');
        if (r.code === CONFIRM_EXIT && isPrice(said.confirm)) throw new ConfirmNeeded(said.confirm, why || 'It costs ' + said.confirm.credits + ' credits and needs the user\'s agreement first; nothing was charged.');
        if (r.code === PENDING_EXIT && isPending(said.pending)) throw new StillMaking(withFitted(said.pending), why || 'It is still being made.');
        const failure = r.code !== 0 ? failureOf(said.error) : undefined;
        if (failure) throw new GenerationFailed(failure, why || 'The generator exited with ' + r.code + ' [' + failure.code + '].');
        if (r.code !== 0) throw new Error(why || 'The generator exited with ' + r.code + '.');
        const count = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
        const [credits, chargedCredits, fitted] = [count(said.credits), count(said.chargedCredits), fittedList(said.fitted)];
        return { ...(credits !== undefined ? { credits } : {}), ...(chargedCredits !== undefined ? { chargedCredits } : {}), ...(typeof said.key === 'string' ? { key: said.key } : {}), ...(typeof said.task === 'string' ? { task: said.task } : {}), ...(fitted ? { fitted } : {}) };
      }),
  };
};

/** One material to make: where it goes in the project, and what it should show. */
export interface MaterialRequest extends GenerateRequest {
  /** Visible role ids from cast.json; [] explicitly declares a shot without people. */
  cast?: string[];
  /**
   * The products of the project's product sheet this file shows (production/product.json; product/requests.ts); []
   * declares that it shows none. Every picture the user gave of them goes with the request as a reference picture,
   * and the sheet's product block into its prompt. A project with a sheet refuses a request without this.
   */
  products?: string[];
  speech?: VisibleSpeech;
  /**
   * The role of the clip's own sound in the video (sound/modes.ts; video-sound.md): "speech", "exhibit", "ambience"
   * or "silent". Left out: speech for a clip with lines, else ambience (silent under a narrator when the reference's
   * places are not heard).
   */
  sound?: SoundMode;
  /** Why this clip carries music of its own: one of the exceptions the project's music plan records (music plan --clip-music). */
  clipMusic?: ClipMusicBasis;
  /** Path in the project, for example "assets/desk.mp4". Its extension says what it is. */
  file: string;
  /** What the material shows, for whoever chooses materials later. Default: the prompt. */
  note?: string;
  /** false: this clip shares nothing with the others, so it neither gives nor takes the anchor picture. */
  anchor?: boolean;
  /** The file of another clip (of this list, or of the project): this clip starts from its last frame, as its firstFrame. */
  continues?: string;
  /** A reviewed source frame to continue from; omitted means the last frame. */
  continueAt?: number;
}

/** motionAmount: how much a clip's picture moves (measure/amount.ts), to hold against the reference shot it is for. */
/**
 * pending: sent and paid for, still being made (submitOnly); task is its task on the platform. queued: not sent yet,
 * because what it starts from (waitsFor) is still being made; a later run sends it. failure: what the generator said of
 * a request that failed (its code, whether it may pass again, the model's reason, what was refunded). fitted: the
 * pictures the generator fitted to the model before it sent them (paths in the project where they are in it).
 */
export interface MadeMaterial { receipt?: string; file: string; kind: GenerateKind; made: boolean; credits?: number; chargedCredits?: number; seconds?: number; motionAmount?: number; error?: string; failure?: Failure; fitted?: FittedPicture[]; anchor?: true; waiting?: true; waitsFor?: string; unanchored?: true; confirm?: PriceToConfirm; pending?: true; task?: string; queued?: true }
/**
 * toConfirm: the prices the user has to agree to before the files that wait for them are made. anchor: the picture the
 * clips got as a reference, and where it came from. A material with waiting was not made because the anchor clip is
 * not there yet: priced only (confirm) when the anchor clip's price waits for the user, not sent at all when it failed.
 */
export interface MaterialsReport { materials: MadeMaterial[]; credits: number; chargedCredits: number; problems: Problem[]; anchor?: { picture: string; from: AnchorSource }; toConfirm?: { credits: number; materials: number }; notes?: string[]; /** The clips of the list that carry music under a recorded exception (R4), for the user with the price. */ clipMusic?: ClipMusicUse[] }

/**
 * What the requests are held to beyond their own shape. times: the template's shots and beats, which give lines that
 * name a beat their times (dialogue.ts); with them, every beat the reference said on camera must be said by one clip
 * of the list, or by a clip the project already has (covered).
 */
export interface RequestPolicy { frames?: boolean; selectedIdentity?: boolean; times?: BeatTimes; covered?: ReadonlySet<number>; /** The exceptions the project records for music inside clips. */ clipMusic?: readonly RecordedException[] }

const VIDEOS = ['.mp4', '.mov', '.webm'];
const PICTURES = ['.png', '.jpg', '.jpeg', '.webp'];
export const NOTES = 'materials.json';
/** The reference lists of a request, and what one entry of each is called. */
const REFERENCES = { images: 'picture', videos: 'clip', audios: 'sound' } as const;
const LISTS = Object.keys(REFERENCES) as (keyof typeof REFERENCES)[];
const ASPECT = /^(\d{1,2}:\d{1,2}|adaptive)$/;

/** The extension of a path as node:path's extname gives it ("" for none, and for a name that starts with its only dot). */
const extOf = (file: string): string => {
  const base = file.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
};

/** The name of a requested file among the inputs the user confirms (inputs/record.ts): "clip:assets/a.mp4", "picture:assets/a.png". */
export const inputKey = (file: string): string => (VIDEOS.includes(extOf(file).toLowerCase()) ? 'clip:' : 'picture:') + file.replace(/\\/g, '/').replace(/^\.\//, '');

const kindOf = (file: string): GenerateKind | undefined => {
  const ext = extOf(file).toLowerCase();
  return VIDEOS.includes(ext) ? 'video' : PICTURES.includes(ext) ? 'image' : undefined;
};

const FRAME_FIX = 'Use frames for a shot that goes on from another clip or needs an exact first picture, and reference pictures ("images") for who or what is in the clip.';

/** What is wrong with the frames of a request: firstFrame, lastFrame and continues. found: the files that exist; clips: the list's clips by file. */
const frameProblems = (r: Partial<MaterialRequest>, at: string, found: ReadonlySet<string>, clips: ReadonlyMap<string, Partial<MaterialRequest>>): Problem[] => {
  if (r.continueAt !== undefined && (!r.continues || !Number.isInteger(r.continueAt) || r.continueAt < 0))
    return [error(at + '.continueAt', '"continueAt" needs "continues" and a nonnegative source frame index.', 'Select the actual cut-out frame of the preceding clip.')];
  if (!usesFrames(r)) return [];
  const out: Problem[] = [];
  const key = r.continues !== undefined ? 'continues' : r.firstFrame !== undefined ? 'firstFrame' : 'lastFrame';
  if (typeof r.file === 'string' && kindOf(r.file) === 'image') return [error(at + '.' + key, 'Only a clip starts from a frame or continues another clip; "' + r.file + '" is a picture.', 'Remove "' + key + '"; a picture takes reference pictures in "images".')];
  if (LISTS.some((k) => Array.isArray(r[k]) && (r[k] as unknown[]).length > 0))
    out.push(error(at + '.' + key, '"firstFrame", "lastFrame" and "continues" cannot be combined with "images", "videos" or "audios": a model starts from a frame or follows references, not both.', FRAME_FIX));
  if (r.continues !== undefined && r.firstFrame !== undefined) out.push(error(at + '.firstFrame', 'A clip that continues another starts from that clip\'s last frame; it cannot name a "firstFrame" too.', 'Remove "firstFrame" or "continues".'));
  if (r.lastFrame !== undefined && r.firstFrame === undefined && r.continues === undefined) out.push(error(at + '.lastFrame', '"lastFrame" is where a clip ends; it needs the picture the clip starts from.', 'Add "firstFrame" (or "continues"), or remove "lastFrame".'));
  for (const k of ['firstFrame', 'lastFrame'] as const) {
    const p = r[k];
    if (p === undefined) continue;
    if (typeof p !== 'string' || !found.has(p) || !PICTURES.includes(extOf(p).toLowerCase())) out.push(error(at + '.' + k, '"' + k + '" is a picture of the project (.png, .jpg or .webp) that exists; ' + JSON.stringify(p) + ' is not.', 'Put the picture into the project and write its path, or remove "' + k + '".'));
  }
  const c = r.continues;
  if (c === undefined) return out;
  const fix = 'Write the "file" of the clip this one goes on from: another clip of this list, or a clip that is already in the project.';
  if (typeof c !== 'string' || kindOf(c) !== 'video' || !(clips.has(c) || found.has(c))) return [...out, error(at + '.continues', '"continues" names a clip of this list or of the project; ' + JSON.stringify(c) + ' is neither.', fix)];
  // Followed back through the list, a chain must end: a clip cannot go on from itself.
  let seen = 0;
  for (let from: string | undefined = c; from !== undefined && seen <= clips.size; seen++) {
    if (from === r.file) return [...out, error(at + '.continues', '"' + r.file + '" would continue itself' + (c === r.file ? '' : ' (through ' + c + ')') + '.', fix)];
    from = clips.get(from)?.continues;
  }
  return out;
};

/** A clip this short is near the shortest a model makes. */
export const SHORT_CLIP = 5;
/** From this many short clips on, a list is asked whether they could be one call. */
export const MANY_SHORT = 3;

/**
 * Advice on how a list is cut into calls: several short clips that could be made in one call. Each call has a sound
 * of its own, so shots made one by one do not sound like one film. Clips that need a call of their own are left out:
 * one with frames, with reference clips or sounds, or that says "anchor": false (another world than the rest).
 */
export const groupingAdvice = (requests: unknown): Problem[] => {
  if (!Array.isArray(requests)) return [];
  const short = requests.flatMap((r: Partial<MaterialRequest> | null, i) =>
    r && typeof r === 'object' && typeof r.file === 'string' && kindOf(r.file) === 'video' && (r.seconds ?? SHORT_CLIP) <= SHORT_CLIP && !usesFrames(r) && r.anchor !== false && !r.videos?.length && !r.audios?.length ? [i] : []);
  if (short.length < MANY_SHORT) return [];
  const seconds = short.reduce((n, i) => n + ((requests[i] as MaterialRequest).seconds ?? SHORT_CLIP), 0);
  return [warning('[' + short[0] + ']', short.length + ' clips of ' + SHORT_CLIP + ' s or less are asked for one by one (' + seconds + ' s in all). Every call has a sound of its own, so shots made one by one do not sound like one film, and a shot shorter than the shortest clip is paid for at the shortest.',
    'When they are consecutive shots of one look, ask for them in one clip up to the model\'s longest: one prompt that lists the shots in order with their lengths and "hard cuts" and asks for one continuous soundtrack; then popost video shots finds the cuts. Keep a clip on its own only for lip-synced speech, an exact first frame, or other reference pictures (video-tools.md, "How many calls").')];
};

/** What is wrong with a list of requests, before anything is paid for. */
export const checkRequests = async (rt: Runtime, requests: unknown, dir: string, policy: RequestPolicy = {}): Promise<Problem[]> => {
  if (!Array.isArray(requests)) return [error('(root)', 'The requests are a JSON list: one entry per material to make.', 'Write [{ "file": "assets/desk.mp4", "prompt": "...", "seconds": 5 }].')];
  const seen = new Set<string>();
  // The reference files that exist, looked up first: the checks below stay one pass over the list.
  const listed = (r: Partial<MaterialRequest>, k: keyof typeof REFERENCES): unknown[] => {
    const list = r[k];
    return Array.isArray(list) ? list : [];
  };
  const named = requests.flatMap((r: Partial<MaterialRequest> | null) => (r && typeof r === 'object' ? [...LISTS.flatMap((k) => listed(r, k)), r.firstFrame, r.lastFrame, r.continues,speechAudio(r.speech)].filter((p): p is string => typeof p === 'string') : []));
  const clips = new Map(requests.flatMap((r: Partial<MaterialRequest> | null) => (r && typeof r === 'object' && typeof r.file === 'string' && kindOf(r.file) === 'video' ? [[r.file, r] as const] : [])));
  const found = new Set<string>();
  for (const p of named) if ((await rt.fs.stat(rt.path.resolve(dir, p))) !== null) found.add(p);
  const durations=new Map<string,number>();
  for(const r of requests as Partial<MaterialRequest>[]){
    const audio=isVisibleSpeech(r?.speech)&&r.speech.mode==='lip-sync'?speechAudio(r.speech):undefined;
    if(!audio||!found.has(audio))continue;
    try {durations.set(audio,await audioSeconds(rt,rt.path.resolve(dir,audio)));}catch{durations.set(audio,NaN);}
  }
  const preserved=new Set<string>();
  if(requests.some((r:Partial<MaterialRequest>|null)=>r?.cast?.length && r.videos?.length)) {
    try { for(const role of (await readCast(rt,dir)).roles)if(role.identity==='user'||role.identity==='reference')preserved.add(role.id); }
    catch { /* The cast preflight reports missing or invalid manifests before generation. */ }
  }
  const each = requests.flatMap((r: Partial<MaterialRequest> | null, i): Problem[] => {
    const at = '[' + i + ']';
    if (!r || typeof r !== 'object') return [error(at, 'A request is an object with "file" and "prompt".', 'Write { "file": "assets/desk.mp4", "prompt": "..." }.')];
    const out: Problem[] = [];
    const file = r.file;
    if (typeof file !== 'string' || !file.trim()) out.push(error(at + '.file', 'A request names the file it makes, inside the project.', 'Write "file": "assets/desk.mp4" (a clip) or "assets/desk.png" (a picture).'));
    else {
      const inside = rt.path.relative(rt.path.resolve(dir), rt.path.resolve(dir, file));
      if (rt.path.isAbsolute(file) || inside.startsWith('..')) out.push(error(at + '.file', '"' + file + '" lies outside the project directory.', 'Write a path under assets/.'));
      else if (!kindOf(file)) out.push(error(at + '.file', '"' + file + '" is neither a clip nor a picture by its extension.', 'End it with .mp4 for a clip, or .png, .webp or .jpg for a picture.', [...VIDEOS, ...PICTURES]));
      if (seen.has(file)) out.push(error(at + '.file', '"' + file + '" is asked for twice.', 'Give every request its own file.'));
      seen.add(file);
    }
    if (typeof r.prompt !== 'string' || !r.prompt.trim()) out.push(error(at + '.prompt', 'A request says what the material should show.', 'Write "prompt": "a tidy desk by a window, slow push-in".'));
    if (r.cast !== undefined && (!Array.isArray(r.cast) || r.cast.some(id => typeof id !== 'string' || !id.trim()) || new Set(r.cast).size !== r.cast.length)) out.push(error(at + '.cast', 'Cast is a list of unique role ids.', 'Use role ids from cast.json, or [] for a shot without people.'));
    if (!policy.selectedIdentity && typeof r.prompt === 'string' && personPrompt.test(r.prompt) && r.cast === undefined && kindOf(String(r.file)) === 'video') out.push(error(at + '.cast', 'This clip describes visible people but has no identity policy.', 'Prepare and complete cast.json, then list its role ids in "cast". Use [] only when no person is visible. New identities are the default.'));
    if (Array.isArray(r.cast) && r.cast.length && r.videos?.length && r.cast.some(id=>!preserved.has(id))) out.push(error(at + '.videos', 'A raw reference video can copy its creator’s face even when a cast image is supplied.', 'Use measured motion and shot descriptions with the locked cast images; reference video is allowed only when all visible identities are explicitly user-selected or preserved.'));
    // Timed lines (dialogue.ts) are held to their language, their beats and their slots; the first form to its one speaker.
    if (isDialogue(r.speech)) out.push(...dialogueProblems(r.speech, { at, cast: Array.isArray(r.cast) ? r.cast : [], ...(typeof r.seconds === 'number' ? { seconds: r.seconds } : {}), ...(policy.times ? { times: policy.times } : {}) }));
    else if (r.speech !== undefined && (!isVisibleSpeech(r.speech) || !r.cast?.includes(r.speech.speaker))) out.push(error(at + '.speech', 'Visible speech needs native or lip-sync mode, final text and a speaker listed in this clip’s cast.', 'Set speech: {"mode":"native","language":"en-US","lines":[{"speaker":"host","text":"Exact spoken words","beat":3}]} (timed lines), or {"mode":"native","speaker":"host","text":"Exact spoken words"}. Replacement voices require mode lip-sync and audio.'));
    const audio = speechAudio(r.speech);
    if (r.speech?.mode === 'lip-sync' && (!audio || !toolCommand(rt, 'POPOST_LIPSYNC_CMD'))) out.push(error(at + '.speech', 'Replacement dialogue needs a final audio file and a real lip-sync tool.', 'Configure POPOST_LIPSYNC_CMD, or keep native speech and its original audio.'));
    if(r.speech?.mode==='lip-sync'&&audio){const seconds=durations.get(audio);if(!found.has(audio)||!Number.isFinite(seconds))out.push(error(at+'.speech.audio','The final voice is missing or unreadable.','Generate/import the final audio before requesting the visible performance.'));else if(r.seconds===undefined||r.seconds<(seconds??0))out.push(error(at+'.seconds','The performance must be at least as long as the final voice.','Set seconds to at least '+Math.ceil(seconds??0)+'; do not stretch mouth motion independently.'));}
    if (r.seconds !== undefined && !(Number.isInteger(r.seconds) && r.seconds >= 1 && r.seconds <= 30)) out.push(error(at + '.seconds', '"seconds" is a whole number from 1 to 30; it is ' + JSON.stringify(r.seconds) + '.', 'Write "seconds": 5.'));
    if (r.anchor !== undefined && typeof r.anchor !== 'boolean') out.push(error(at + '.anchor', '"anchor" is false for a clip that shares nothing with the others; it is ' + JSON.stringify(r.anchor) + '.', 'Write "anchor": false, or remove it.'));
    if (r.aspect !== undefined && !(typeof r.aspect === 'string' && ASPECT.test(r.aspect))) out.push(error(at + '.aspect', '"aspect" is a ratio such as "16:9", "9:16" or "1:1", or "adaptive"; it is ' + JSON.stringify(r.aspect) + '.', 'Write "aspect": "16:9".', ['16:9', '9:16', '1:1', 'adaptive']));
    out.push(...frameProblems(r, at, found, clips));
    if (usesFrames(r) && policy.frames === false) {
      const field = r.continues !== undefined ? 'continues' : r.firstFrame !== undefined ? 'firstFrame' : 'lastFrame';
      out.push(error(at + '.' + field, 'The selected generator takes no first frame or last frame as an exact constraint.', 'Keep the action in one request, or cut at a real shot boundary and use identity, product and location references.'));
    }
    out.push(...modeProblems(r, at, policy.clipMusic ?? [], kindOf(String(r.file)) !== 'image'));
    for (const k of LISTS) {
      for (const [j, p] of listed(r, k).entries()) {
        if (typeof p !== 'string' || !found.has(p)) out.push(error(at + '.' + k + '[' + j + ']', 'The reference ' + REFERENCES[k] + ' ' + JSON.stringify(p) + ' does not exist in ' + dir + '.', 'Put the file there, or remove it from "' + k + '".'));
      }
    }
    return out;
  });
  // With the template: every beat the reference said on camera is said by exactly one clip (dialogue.ts).
  const whole = policy.times ? coverageProblems(requests.filter((r): r is Partial<MaterialRequest> => r !== null && typeof r === 'object'), policy.times, policy.covered) : [];
  return [...each, ...whole];
};

/** The beats the clips a project already has say: the lines of their speech receipts (<clip>.speech.json) that name a beat. */
export const beatsSaid = async (rt: Runtime, dir: string, files: readonly string[]): Promise<Map<number, string[]>> => {
  const out = new Map<number, string[]>();
  for (const file of new Set(files)) {
    const receipt = await rt.fs.readText(rt.path.resolve(dir, file) + '.speech.json').then((t) => JSON.parse(t) as { lines?: { beat?: unknown }[] }, () => undefined);
    for (const l of Array.isArray(receipt?.lines) ? receipt.lines : []) if (Number.isInteger(l?.beat)) out.set(l.beat as number, [...(out.get(l.beat as number) ?? []), file]);
  }
  return out;
};

/** The beats said by clips of the project that this list does not ask for: its agreed clips' receipts. */
const saidBefore = async (rt: Runtime, dir: string, requests: readonly MaterialRequest[]): Promise<Set<number>> => {
  const record = await readClipRecord(rt, dir).catch(() => undefined);
  const listed = new Set(requests.map((r) => r.file));
  const others = [...(record?.plan ?? []), ...(record?.clips ?? [])].map((c) => c.file).filter((f): f is string => typeof f === 'string' && !listed.has(f));
  return new Set((await beatsSaid(rt, dir, others)).keys());
};

/** The picture that carries what the clips share (a person, a product, a place) from one clip to the others, beside the clips. */
export const ANCHOR_FILE = 'anchor.jpg';
const CLOSE = /close-?up|macro|detail shot|特写/i;

/** A clip made from frames: it starts from a picture (its own, or the last frame of the clip it continues). */
const usesFrames = (r: Partial<MaterialRequest>): boolean => r.firstFrame !== undefined || r.lastFrame !== undefined || r.continues !== undefined;

/**
 * A clip that may give or take the anchor picture: any clip whose request does not say "anchor": false and that is not
 * made from frames (a model starts from a frame or follows references, not both).
 */
const takesAnchor = (r: MaterialRequest): boolean => kindOf(r.file) === 'video' && !r.cast?.length && r.anchor !== false && !usesFrames(r);

/**
 * Which clip the others should look like: the first one that is not a close-up (a close-up shows a hand or a
 * fabric, not who is in the video), else the first clip. Clips that opted out are passed over.
 */
export const anchorIndex = (requests: MaterialRequest[]): number => {
  const clips = requests.map((r, i) => ({ r, i })).filter((x) => takesAnchor(x.r));
  return (clips.find((x) => !CLOSE.test(x.r.prompt)) ?? clips[0])?.i ?? -1;
};

/** A frame from the middle of a clip, as a picture a generator can take as a reference. */
const grabAnchor = async (rt: Runtime, clip: string, out: string): Promise<void> => {
  const p = await probe(rt, clip);
  await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-ss', ((p.frames / p.fps) / 2).toFixed(3), '-i', clip, '-frames:v', '1', '-q:v', '2', out]);
};

/**
 * A picture the caller gives as the anchor of every clip (a path in the project): no clip is made first for it.
 * person: the picture is one person (a character of the user's library), with what is known of them.
 */
export interface AnchorPicture { file: string; person?: { name?: string; description?: string } }

/** Where the anchor picture of a run came from. */
export type AnchorSource = 'clip' | 'image' | 'character';

const NOTHING_ADDED = 'add nothing from it that the description above does not ask for.';

/**
 * The sentence that points a clip at the anchor picture. It asks only for what the clip shares with the picture to
 * look the same, so it holds for a clip of a product alone as for one of a person: it never asks for a person.
 */
export const anchorSentence = (n: number, source: AnchorSource, person?: AnchorPicture['person']): string => {
  if (pl('', 'zh')) {
    if (source === 'character') {
      const who = [person?.name, person?.description].map((s) => s?.replace(/\s+/g, ' ').trim()).filter(Boolean).join('：').slice(0, 400);
      return '@image' + n + ' 是这条视频里的人物' + (who ? '（' + who + '）' : '') + '。本片段中出现人物时就是这个人，脸、发型和身材相同；上面的描述没有要求的人物不要添加。';
    }
    return (source === 'clip' ? '@image' + n + ' 是同一条视频另一个片段的一帧。' : '@image' + n + ' 展示的是这条视频各片段中保持不变的人或物。') + '本片段与它共有的内容（人物及其服装、商品、场所）要和图中完全一样；上面的描述没有要求的内容，不要从图中添加。';
  }
  if (source === 'character') {
    const who = [person?.name, person?.description].map((s) => s?.replace(/\s+/g, ' ').trim()).filter(Boolean).join(': ').slice(0, 400);
    return '@image' + n + ' is the person of this video' + (who ? ' (' + who + ')' : '') + '. When a person appears in this clip it is that person, with the same face, hair and build; add no person the description above does not ask for.';
  }
  const what = source === 'clip' ? '@image' + n + ' is a frame of another clip of the same video.' : '@image' + n + ' shows who or what stays the same through the clips of this video.';
  return what + ' Whatever this clip shares with it (a person and their clothes, a product, a place) looks exactly as it does there; ' + NOTHING_ADDED;
};

/** A request with the anchor picture as its last reference, and the sentence that points at it. */
const anchored = (r: MaterialRequest, picture: string, source: AnchorSource, person?: AnchorPicture['person'], product = false): MaterialRequest => {
  const images = [...(r.images ?? []), picture];
  // The anchor may be a generated frame: the product is held to the user's own pictures, never to it.
  return { ...r, images, prompt: r.prompt.trim() + ' ' + anchorSentence(images.length, source, person) + (product ? pl(' The product follows its own pictures named above, not @image' + images.length + '.', '商品以上面指明的商品图片为准，不以 @image' + images.length + ' 为准。') : '') };
};

const readNotes = (rt: Runtime, dir: string): Promise<Record<string, string>> =>
  rt.fs.readText(rt.path.join(dir, NOTES)).then((t) => JSON.parse(t) as Record<string, string>, () => ({}));

/** The requests in the order they are made: the anchor clip first, and a clip after the one it continues. */
const inOrder = (requests: MaterialRequest[], first: number): MaterialRequest[] => {
  const out = first >= 0 ? [requests[first] as MaterialRequest] : [];
  const listed = new Set(requests.map((r) => r.file));
  const placed = new Set(out.map((r) => r.file));
  let left = requests.filter((_r, i) => i !== first);
  while (left.length) {
    const ready = left.filter((r) => !r.continues || placed.has(r.continues) || !listed.has(r.continues));
    // checkRequests refuses a circle; should one get here, the rest goes in the order written.
    for (const r of ready.length ? ready : left) {
      out.push(r);
      placed.add(r.file);
    }
    left = left.filter((r) => !placed.has(r.file));
  }
  return out;
};

/** The fitted pictures a generator reported, with the paths of the project's own pictures relative to it. */
const inProject = (rt: Runtime, dir: string, fitted: readonly FittedPicture[]): FittedPicture[] =>
  fitted.map((f) => {
    const inside = rt.path.relative(dir, f.file);
    return inside && !inside.startsWith('..') && !rt.path.isAbsolute(inside) ? { ...f, file: inside.split(rt.path.sep).join('/') } : f;
  });

/** Where the last frame of a clip is kept, beside it: "assets/walk.mp4" -> "assets/walk.last.png". */
export const lastFrameFile = (clip: string): string => clip.slice(0, clip.length - extOf(clip).length) + '.last.png';

/** The last frame of a clip of the project as a picture beside it, taken again when the clip is newer than the picture. */
const lastFrameOf = async (rt: Runtime, dir: string, clip: string, frame?: number): Promise<string> => {
  const from = rt.path.resolve(dir, clip);
  const to = rt.path.resolve(dir, frame === undefined ? lastFrameFile(clip) : lastFrameFile(clip).replace('.last.png', '.frame-' + frame + '.png'));
  const p = await probe(rt, from);
  const index = frame ?? Math.max(0, p.frames - 1);
  if (index >= p.frames) throw new Error('continueAt ' + index + ' lies outside ' + clip + ' (' + p.frames + ' frames). Nothing was sent.');
  // Re-extract the selected frame so replacing source bytes cannot reuse a stale anchor with an unchanged timestamp.
  await extractFrame(rt, from, index, to);
  return to;
};

/** The codes of a failed clip whose advice is known (failure.ts), as a generator's message may name them: "... [CONTENT_REJECTED]". */
const KNOWN_FAILURE = /\[(CONTENT_REJECTED|VIDEO_REQUEST_REJECTED|VIDEO_OPTION_UNSUPPORTED|UPSTREAM_ERROR)\]/;

/**
 * Why a material could not be made, and what to do next. A generator that said why (failure) is told by its code and
 * reason, with the credits that came back; one that only named a known code in its message is advised by that code.
 * The advice (failure.ts) never tells a request the model will never take to be sent again unchanged, and a refused
 * voice sample stops for the user. hadSound: the request had reference sounds.
 */
const failedProblem = (m: MadeMaterial, hadSound: boolean): { message: string; fix: string } => {
  const named = m.error?.match(KNOWN_FAILURE)?.[1];
  const f = m.failure ?? (named ? withSound({ code: named }, hadSound) : undefined);
  const money = m.failure?.refundedCredits ? ' Its ' + m.failure.refundedCredits + ' credits were refunded.' : '';
  const message = m.failure?.reason ? 'It could not be made [' + m.failure.code + ']: ' + m.failure.reason + '.' + money : 'It could not be made: ' + m.error;
  return { message, fix: f ? nextAfter(f) : 'Read the message; a request that was refused cost nothing. Run the command again to make only what is missing.' };
};

/**
 * Makes every requested material that does not exist yet, one after another, and records what each shows. A request
 * that fails is reported and the others go on: what was made stays made.
 *
 * The anchor keeps what the clips share the same (text alone does not: "the same young woman" gave a different woman
 * in every clip). Every clip that does not say "anchor": false gets one picture as a reference, with a sentence that
 * points at it (anchorSentence). The picture is o.picture when the caller gives one. Otherwise one of the requested
 * clips is made first (anchorIndex) and a frame of it is saved beside the clips (ANCHOR_FILE): no clip is made that
 * was not asked for. That is the default for two or more such clips (o.anchor undefined), off with o.anchor false,
 * and on for a single clip too with o.anchor true (a later run then finds the picture).
 *
 * A clip that continues another starts from that clip's last frame (lastFrameOf), so it is made after it. A clip
 * with frames takes no anchor: a model starts from a frame or follows references, never both.
 *
 * While a clip another one needs is not there (the anchor clip, the clip it continues), the one that needs it is
 * not made: without it, it would be paid for and not match. When the needed clip failed it is not sent at all; when
 * the needed clip's price waits for the user it is sent for its price only (GenerateRequest.priceOnly, without the
 * frames or the anchor, which do not change a price), so that the user is shown the total of the whole list at once.
 *
 * Every file is sent with its project (POPOST_GEN_PROJECT: its charges join the project's task) and every clip with its
 * file and request hash (POPOST_GEN_FILE, _REQUEST), so that the built-in generator holds it to the clips the user agreed
 * to (approved.ts). o.plan (materials --confirm): the clips of
 * this list become the agreed clips when the project has none yet.
 */
export const makeMaterials = async (rt: Runtime, o: MaterialsRun): Promise<MaterialsReport> =>
  withPromptLang(o.lang ?? (await readProjectLang(rt, o.dir)), o.policy ?? 'user', () => makeMaterialsIn(rt, o));

type MaterialsRun = Parameters<typeof makeMaterialsIn>[1] & { /** The language of the program's own prompt sentences; default: the project's (production/language.json). */ lang?: string; /** How the model in use takes prompts (prompt-lang.ts); default "user". */ policy?: PromptPolicy };

const makeMaterialsIn = async (rt: Runtime, o: { requests: MaterialRequest[]; dir: string; generator: Generator; anchor?: boolean; picture?: AnchorPicture; plan?: boolean; /** The product rules' view of the run: the model's reference limits, and whether files are paid for now (product/requests.ts). */ product?: { limits?: ReferenceLimits; unread?: string; paying?: boolean }; times?: BeatTimes; music?: boolean; modes?: ModeContext; frames?: boolean; provider?: MaterialProvider; submitOnly?: boolean; onStep?: (file: string, done: number, total: number) => void }): Promise<MaterialsReport> => {
  const replication = await materialReplicationProblems(rt, o.dir, o.requests);
  if (replication.problems.some(p => p.level === 'error')) return { materials: [], credits: 0, chargedCredits: 0, problems: replication.problems };
  if (replication.forbidNewSpeech) o = { ...o, requests: o.requests.map(r => ({ ...r, prompt: r.prompt + pl(' Do not add dialogue, voice-over, spoken narration or lip-synced speech. Preserve the requested music, effects and ambience; absence of narration does not mean silence.', ' 不要添加对白、画外音、旁白或对口型的语音。保留所要求的音乐、音效和环境声；没有旁白不等于没有声音。') })) };
  else if (replication.forbidNewNarration) o = { ...o, requests: o.requests.map(r => ({ ...r, prompt: r.prompt + pl(' Do not add a voice-over or narrator. Preserve only the planned source-role dialogue, music/vocals, effects and ambience.', ' 不要添加画外音或旁白。只保留计划中的原角色对白、音乐/人声、音效和环境声。') })) };
  const before = Array.isArray(o.requests) && o.times ? await saidBefore(rt, o.dir, o.requests) : undefined;
  const problems = await checkRequests(rt, o.requests, o.dir, {selectedIdentity:!!o.picture, frames: o.frames, ...(o.times ? { times: o.times } : {}), ...(before ? { covered: before } : {}), clipMusic: await clipMusicExceptions(rt, o.dir)});
  if (problems.length) return { materials: [], credits: 0, chargedCredits: 0, problems };
  const said: string[] = [];
  // The video's music is one separate track (o.music): its clips are asked for without music of their own, unless the
  // video is one generated clip, whose own continuous soundtrack may stay.
  const clipFiles = new Set([...o.requests.filter((r) => kindOf(r.file) === 'video').map((r) => r.file), ...((await readClipRecord(rt, o.dir).catch(() => undefined))?.plan ?? []).map((c) => c.file)]);
  // What the signature of an existing clip was made with: the sentence about music it got before the modes existed.
  const separateMusic = o.music === true && clipFiles.size > 1;
  // A strict remake of a reference keeps the sound its contract plans: the modes then apply only where a request names one.
  const strict = replication.forbidNewSpeech === true || replication.forbidNewNarration === true;
  const sound = await clipSoundOf(rt, o.dir, { strict, clips: clipFiles.size > 0, ...(o.modes ? { modes: o.modes } : {}) });
  said.push(...sound.notes);
  const locked = new Map<string, Awaited<ReturnType<typeof castImages>>>();
  const voices = new Map<string, VoiceProfile>();
  /** The speakers of a clip whose registered voices go with it as reference sounds, in the order they speak. */
  const spoken = new Map<string, { id: string; profile: VoiceProfile }[]>();
  const uses = new Map<string, number>();
  for (const r of o.requests) for (const id of r.cast ?? []) uses.set(id, (uses.get(id) ?? 0) + 1);
  for (const r of o.requests) if (r.cast?.length) {
    try {
      const cast=await castImages(rt,o.dir,r.cast,uses);
      const hashes=await Promise.all(cast.images.map(p=>rt.fs.readFile(rt.path.resolve(o.dir,p)).then(sha256)));
      for(const frame of [r.firstFrame,r.lastFrame])if(frame&&!hashes.includes(sha256(await rt.fs.readFile(rt.path.resolve(o.dir,frame)))))throw new Error('A cast-conditioned first/last frame must be a completed cast image. Import the real generated scene anchor; do not start from an unregistered reference creator frame.');
      if(r.continues){const parent=o.requests.find(p=>p.file===r.continues);if(!parent||r.cast.some(id=>!parent.cast?.includes(id)))throw new Error('A continued cast performance must name a request with the same declared cast in this list.');}
      locked.set(r.file,cast);
    }
    catch (e) { problems.push(error(r.file + '.cast', String(e), 'Complete every identity image before generating any clip.')); }
  }
  for (const r of o.requests) if (r.speech) {
    const speaker = speakersOf(r.speech)[0] ?? '';
    if (r.speech.mode === 'native') {
      // A person who speaks in a clip speaks natively whatever voice the project registered: the registered voice is
      // the timbre reference where it can be one (native-reference, a clip made from references), and otherwise the
      // clip speaks with the model's voice, which is said, never refused.
      const refs: { id: string; profile: VoiceProfile }[] = [];
      for (const id of speakersOf(r.speech)) { const profile = await voiceProfile(rt,o.dir,id).catch(() => undefined); if (profile) refs.push({ id, profile }); }
      if (!refs.length) continue;
      // The registered voice goes to every speaking clip of its character as the reference of its voice (voice/sample.ts),
      // whatever way it was registered: the person then sounds the same on camera and in the voice-over.
      if (!usesFrames(r)) { spoken.set(r.file, refs); if (refs[0]?.id === speaker) voices.set(r.file, refs[0].profile); continue; }
      said.push(r.file + ': ' + refs.map((v) => v.id).join(', ') + ' speak' + (refs.length === 1 ? 's' : '') + ' with the video model\'s own voice; the voice registered for the project is not passed as a reference (this clip starts from a frame, and a clip made from frames takes no references). Listen to the clip beside the voice-over.');
      continue;
    }
    try {
      const profile = await voiceProfile(rt,o.dir,speaker);
      if (!profile) continue;
      const audio = speechAudio(r.speech) ?? '';
      const receipt = JSON.parse(await rt.fs.readText(rt.path.resolve(o.dir,audio)+'.voice.json')) as {speaker?:string;voiceReferenceHash?:string;audioSha256?:string};
      if (receipt.speaker!==profile.id || receipt.voiceReferenceHash!==profile.sha256 || receipt.audioSha256!==sha256(await rt.fs.readFile(rt.path.resolve(o.dir,audio)))) throw new Error('The final dialogue does not match this project’s shared voice. Generate it with video voice speak.');
      voices.set(r.file,profile);
    } catch(e) { problems.push(error(r.file+'.speech.voice',String(e),'Use the registered voice for every lip-synced shot and the voice-over.')); }
  }
  if (problems.length) return { materials: [], credits: 0, chargedCredits: 0, problems };
  // The product: every request that shows it carries the user's pictures and the sheet's block, or nothing is made.
  const sheet = await readProductSheet(rt, o.dir);
  const productProblems = await productRequestProblems(rt, o.requests, o.dir, { loaded: sheet, castPictures: await castPictureCount(rt, o.dir), ...o.product });
  if (productProblems.some((p) => p.level === 'error')) return { materials: [], credits: 0, chargedCredits: 0, problems: productProblems };
  const pictureHash = o.picture ? await rt.fs.readFile(rt.path.resolve(o.dir, o.picture.file)).then(sha256, () => undefined) : undefined;
  /** The caller's anchor picture is one of the product's own pictures: a request that shows the product has it already. */
  const anchorIsProduct = (r: MaterialRequest): boolean => pictureHash !== undefined && (sheet.sheet?.products ?? []).some((p) => r.products?.includes(p.id) && p.pictures.some((x) => x.sha256.toLowerCase() === pictureHash));
  const limit = o.product?.limits?.maxReferenceImages;
  if (o.plan) await startPlan(rt, o.dir, o.requests.filter((r) => kindOf(r.file) === 'video').map((r) => ({ file: r.file, request: requestHash(rt, r) })));
  const notes = await readNotes(rt, o.dir);
  const exists = async (p: string): Promise<boolean> => (await rt.fs.stat(p)) !== null;
  const materials: MadeMaterial[] = [];
  const takers = o.requests.filter(takesAnchor).length;
  const fromClip = !o.picture && o.anchor !== false && takers >= (o.anchor ? 1 : 2);
  const first = fromClip ? anchorIndex(o.requests) : -1;
  const order = inOrder(o.requests, first);
  const anchorFile = first >= 0 ? (o.requests[first] as MaterialRequest).file : undefined;
  const source: AnchorSource | undefined = o.picture ? (o.picture.person ? 'character' : 'image') : fromClip ? 'clip' : undefined;
  let picture: string | undefined = o.picture?.file;
  /** The clips that were asked for and are not there: failed (or waiting themselves), or priced and waiting for the user. */
  const absent = new Map<string, 'failed' | 'priced' | 'pending'>();
  for (const [i, original] of order.entries()) {
    const cast = locked.get(original.file);
    const voice = voices.get(original.file);
    // The product's pictures and block come right after the request's own words and pictures; the cast's stay the final ones.
    const shown = withProducts(original, sheet.sheet);
    const base = shown?.request ?? original;
    const withCast = cast ? { ...base, ...(!usesFrames(base) ? { images: [...(base.images ?? []), ...cast.images] } : {}), prompt: base.prompt + ' ' + cast.instruction } : base;
    // Every speaker's sample as a reference sound, named in the prompt: one voice per character, on camera and off.
    const refs = original.speech?.mode === 'native' ? (spoken.get(original.file) ?? []) : [];
    const { ids, samples } = await speakerSamples(rt, o.dir, original.file, refs, said);
    const asked = ids.length ? { ...withCast, audios: [...(withCast.audios ?? []), ...samples], prompt: withCast.prompt + VOICE_NAMED(ids, (withCast.audios?.length ?? 0) + 1) } : withCast;
    // Speech as it is sent: timed lines get their slots from the template here (checkRequests made sure each has one).
    const sent: SentSpeech | undefined = isDialogue(original.speech) ? timedDialogue(original.speech, o.times) : original.speech;
    const hashed = (paths: readonly (string | undefined)[]) => Promise.all(paths.filter((p): p is string => typeof p === 'string').map(async p => [p, await rt.fs.readFile(rt.path.resolve(o.dir,p)).then(sha256,()=>null)] as const));
    const dependenciesOf = (r: MaterialRequest) => hashed([...LISTS.flatMap(k=>r[k]??[]),r.firstFrame,r.lastFrame,r.continues,speechAudio(r.speech)]);
    // The role of the sound is kept in the clip's mode receipt, not in its signature: naming it later does not disown a clip.
    const signed = ({ sound: _sound, clipMusic: _music, ...r }: MaterialRequest): MaterialRequest => r;
    const rest = { ...(sent && 'lines' in sent ? { lines: sent.lines } : {}), ...(separateMusic ? { separateMusic: true as const } : {}) };
    const signatures = materialSignatures({ request: signed(asked), voiceHash: voice?.sha256, dependencies: await dependenciesOf(asked), ...rest },
      cast?.legacyInstructions?.map(instruction => ({ ...signed(asked), prompt: original.prompt + ' ' + instruction + (ids.length ? VOICE_NAMED(ids, (withCast.audios?.length ?? 0) + 1) : '') })) ?? []);
    // A clip made before every speaking clip took a voice sample keeps its signature: made with the whole registered
    // reference under the earlier sentence (a voice registered native-reference), or without any (audio-first).
    if (refs.length) {
      const first = refs[0]!.profile;
      const before = { ...withCast, audios:[...(withCast.audios??[]),first.reference], prompt:withCast.prompt+' @audio'+((withCast.audios?.length??0)+1)+' defines the voice identity and timbre only. Speak the exact new dialogue with that voice, never the reference recording’s words. Keep the speaker’s voice stable across all shots.' };
      signatures.push(
        ...materialSignatures({ request: signed(before), voiceHash: first.sha256, dependencies: await dependenciesOf(before), ...rest },
          cast?.legacyInstructions?.map(instruction => ({ ...signed(before), prompt: original.prompt + ' ' + instruction + before.prompt.slice(withCast.prompt.length) })) ?? []),
        ...materialSignatures({ request: signed(withCast), dependencies: await dependenciesOf(withCast), ...rest }, cast?.legacyInstructions?.map(instruction => ({ ...signed(withCast), prompt: original.prompt + ' ' + instruction })) ?? []),
      );
    }
    const signature = signatures[0]!;
    const isAnchor = first >= 0 && i === 0;
    const takes = source !== undefined && takesAnchor(asked) && !isAnchor;
    const needs = [...(takes && anchorFile ? [anchorFile] : []), ...(asked.continues ? [asked.continues] : [])];
    const kind = kindOf(asked.file) as GenerateKind;
    const mode = sound.modeOf(original);
    const basis = mode ? sound.basisOf(original) : undefined;
    const target = rt.path.resolve(o.dir, asked.file);
    o.onStep?.(asked.file, i, o.requests.length);
    let entry: MadeMaterial = { file: asked.file, kind, made: false };
    if ((cast || asked.speech) && await exists(target)) {
      const previous = await rt.fs.readText(target + '.generation.json').catch(() => '');
      if (!signatures.includes(previous)) { materials.push({ ...entry, error: 'Existing clip has different or missing cast/speech provenance. Keep it and choose a new output filename for this request.' }); continue; }
    }
    if (shown && await exists(target)) {
      const previous = await rt.fs.readText(receiptFile(target)).catch(() => '');
      if (previous !== JSON.stringify(shown.receipt, null, 2)) { materials.push({ ...entry, error: 'Existing file was not made with the product sheet as it stands (' + receiptFile(asked.file) + ' is missing or differs): it was made without the product\'s pictures, or the sheet changed since. Keep it and choose a new output filename for this request.' }); continue; }
    }
    if (!(await exists(target))) {
      const failed = needs.find((f) => absent.get(f) === 'failed');
      if (failed) {
        absent.set(asked.file, 'failed');
        materials.push({ ...entry, waiting: true, waitsFor: failed });
        continue;
      }
      // What it starts from is still being made: it is sent by a later run, once that file is there.
      const making = needs.find((f) => absent.get(f) === 'pending');
      if (making) {
        absent.set(asked.file, 'pending');
        materials.push({ ...entry, queued: true, waitsFor: making });
        continue;
      }
      const priced = needs.find((f) => absent.get(f) === 'priced');
      const priceOnly = priced !== undefined;
      await rt.fs.mkdir(rt.path.dirname(target));
      const partial = target + '.partial' + rt.path.extname(target);
      try {
        // The anchor is the last in the order of reference pictures (product, cast, the request's own, anchor): it is left out when the model has no room for it.
        const full = limit !== undefined && (asked.images?.length ?? 0) >= limit;
        const gets = takes && picture !== undefined && !priceOnly && !(asked.images ?? []).includes(picture) && !anchorIsProduct(asked) && !full;
        if (takes && picture !== undefined && !priceOnly && full) said.push(asked.file + ': made without the anchor picture: the video model takes ' + limit + ' reference pictures and the request\'s own (the product\'s first) fill them.');
        const r = gets && picture && source ? anchored(asked, picture, source, o.picture?.person, shown !== undefined) : asked;
        const at = (p: string): string => rt.path.resolve(o.dir, p);
        const references = Object.fromEntries(LISTS.flatMap((k) => (r[k]?.length ? [[k, (r[k] ?? []).map(at)]] : [])));
        const start = priceOnly ? undefined : asked.continues ? await lastFrameOf(rt, o.dir, asked.continues, asked.continueAt) : asked.firstFrame ? at(asked.firstFrame) : undefined;
        const frames = { ...(start ? { firstFrame: start } : {}), ...(start && asked.lastFrame ? { lastFrame: at(asked.lastFrame) } : {}) };
        const tail = mode ? sound.tailOf(original, mode) : separateMusic && kind === 'video' ? noMusic() : '';
        const request: GenerateRequest = { prompt: r.prompt + (sent ? speechPrompt(sent) : '') + tail, ...(mode === 'silent' ? { audio: false as const } : {}), ...(r.seconds ? { seconds: r.seconds } : {}), ...(r.aspect ? { aspect: r.aspect } : {}), ...references, ...frames, ...(priceOnly ? { priceOnly: true as const } : {}) };
        // The project (its task, for pictures too) and, for a clip, which agreed clip it is.
        // POPOST_GEN_WHAT: the clip in the request's own words, for the agreed list and the user (not the sentences added here).
        const agreement: Record<string, string> = { POPOST_GEN_PROJECT: o.dir, POPOST_GEN_INPUT: inputKey(original.file), ...(kind === 'video' ? { POPOST_GEN_FILE: original.file, POPOST_GEN_REQUEST: requestHash(rt, original), POPOST_GEN_WHAT: original.prompt } : {}), ...(o.submitOnly ? { POPOST_GEN_NO_WAIT: '1' } : {}) };
        const made = await o.generator.make(kind, request, partial, agreement);
        const charged = made.chargedCredits ?? made.credits;
        if(made.credits!==undefined)entry={...entry,credits:made.credits};
        if (charged !== undefined) entry = { ...entry, chargedCredits: charged };
        if (!(await exists(partial))) throw new Error('The generator finished without writing the file.');
        if (sent) { const limitation = await finalizeSpeech(rt, partial, sent, o.dir, target); if (limitation) said.push(asked.file + ': ' + limitation); }
        // A silent clip is never heard: a model that made a sound track anyway loses it here.
        const stripped = mode === 'silent' && (await probe(rt, partial).then((p) => p.hasAudio, () => false)) ? await stripSound(rt, partial) : false;
        const receipt = o.provider ? materialReceiptFile(asked.file) : undefined;
        const provenance: MaterialReceipt | undefined = o.provider ? {
          version: 1, pipeline: 'popost video materials', provider: o.provider,
          sha256: await sha256File(rt, partial), requestHash: requestHash(rt, original),
          ...(asked.continues ? { continues: asked.continues, ...(asked.continueAt !== undefined ? { continueAt: asked.continueAt } : {}) } : {}),
        } : undefined;
        await rt.fs.rename(partial, target);
        if (receipt && provenance) {
          await writeJson(rt, rt.path.resolve(o.dir, receipt), provenance);
          entry = { ...entry, receipt };
        }
        if (made.task) entry = { ...entry, task: made.task };
        if (made.fitted) entry = { ...entry, fitted: inProject(rt, o.dir, made.fitted) };
        if (mode) await writeModeReceipt(rt, target, { sound: mode, ...(basis ? { clipMusic: basis } : {}), ...(stripped ? { stripped: true as const } : {}) });
        if (asked.speech) for (const ext of ['.speech.wav','.speech.json']) if (await exists(partial + ext)) await rt.fs.rename(partial + ext, target + ext);
        if (cast || asked.speech) await rt.fs.writeFile(target + '.generation.json', signature);
        if (shown) await rt.fs.writeFile(receiptFile(target), JSON.stringify(shown.receipt, null, 2));
        // A generator that does not know "priceOnly" and had the budget made the clip: it is there, without what it waited for.
        entry = { ...entry, made: true, ...(priceOnly ? { unanchored: true as const, waitsFor: priced } : {}) };
      } catch (e) {
        await rt.fs.rm(partial);
        for(const ext of ['.speech.wav','.speech.json'])await rt.fs.rm(partial+ext);
        if (e instanceof StillMaking) {
          absent.set(asked.file, 'pending');
          const charged = e.pending.chargedCredits;
          materials.push({ ...entry, pending: true, ...(e.pending.task ? { task: e.pending.task } : {}), ...(charged !== undefined ? { chargedCredits: charged } : {}), ...(e.pending.fitted ? { fitted: inProject(rt, o.dir, e.pending.fitted) } : {}) });
          continue;
        }
        absent.set(asked.file, e instanceof ConfirmNeeded ? 'priced' : 'failed');
        materials.push({ ...entry, error: e instanceof Error ? e.message : String(e), ...(e instanceof ConfirmNeeded ? { confirm: e.confirm } : {}), ...(e instanceof GenerationFailed ? { failure: withSound(e.failure, (asked.audios?.length ?? 0) > 0) } : {}), ...(priceOnly ? { waiting: true as const, waitsFor: priced } : {}) });
        continue;
      }
    }
    if (!entry.made && o.provider && await readMaterialReceipt(rt, target)) entry = { ...entry, receipt: materialReceiptFile(asked.file) };
    // A clip that was there before its request named the role of its sound gets the receipt the mix reads; the file stays as it is.
    if (mode && original.sound !== undefined && !(await readModeReceipt(rt, target))) await writeModeReceipt(rt, target, { sound: mode, ...(basis ? { clipMusic: basis } : {}) });
    if (kind === 'video') {
      const p = await probe(rt, target).catch(() => undefined);
      if (p) entry = { ...entry, seconds: Math.round((p.frames / p.fps) * 100) / 100 };
      const amount = p ? await clipAmount(rt, target).catch(() => undefined) : undefined;
      if (amount !== undefined) entry = { ...entry, motionAmount: amount };
    }
    if (isAnchor && kind === 'video') {
      // The anchor's frame is taken once and kept: a second run uses the same picture.
      const rel = rt.path.join(rt.path.dirname(asked.file), ANCHOR_FILE);
      // A clip no frame can be taken from (a damaged file) leaves the others waiting, like a clip that was not made.
      const got = (await exists(rt.path.resolve(o.dir, rel))) || (await grabAnchor(rt, target, rt.path.resolve(o.dir, rel)).then(() => true, () => false));
      if (got) picture = rel;
      else absent.set(asked.file, 'failed');
      entry = { ...entry, anchor: true };
    }
    notes[asked.file] = asked.note ?? asked.prompt;
    await rt.fs.writeFile(rt.path.join(o.dir, NOTES), JSON.stringify(notes, null, 1) + '\n');
    materials.push(entry);
  }
  const failedError = (m: MadeMaterial) => {
    const request = o.requests.find((r) => r.file === m.file);
    const { message, fix } = failedProblem(m, (request?.audios?.length ?? 0) > 0);
    return error(m.file, message, fix + (source && m.file !== anchorFile && request && takesAnchor(request) ? ' It was sent with the anchor picture as a reference picture: a generator that takes none needs --no-anchor.' : ''));
  };
  const why = (m: MadeMaterial): string => (m.waitsFor === anchorFile && !o.requests.some((r) => r.file === m.file && r.continues === m.waitsFor) ? 'a frame of it goes to this clip as a reference picture, so that the clips show the same person, product and place' : 'this clip starts from its last frame');
  const failed = materials.filter((m) => m.error).map((m) =>
    m.confirm
      ? m.confirm.reason === 'unplanned'
        ? error(m.file, 'It was not made: it is outside the recorded clip plan and costs ' + m.confirm.credits + ' credits. Nothing was charged for it.', unplannedNext(m.confirm.clip?.key))
        : error(m.file, 'It was not made: it costs ' + m.confirm.credits + ' credits, and the user has not agreed to that price. Nothing was charged.', 'Show the user the price with what it buys (confirm has the total and each clip\'s model, resolution, seconds and aspect ratio). Only after they agree, or when it fits what is left of the agreed budget, run again with --confirm --max-credits N.')
      : failedError(m),
  );
  const held = materials.filter((m) => m.waiting && !m.confirm && !m.queued).map((m) =>
    error(m.file, 'It was not sent: it waits for ' + m.waitsFor + ' (' + why(m) + '), and that clip is not there' + (materials.some((x) => x.file === m.waitsFor && !x.error && !x.waiting) ? ' as a file a frame can be read from' : '') + '. Nothing was charged for it.',
      'Get ' + m.waitsFor + ' made first (its own problem says how; a file no frame can be read from is deleted and made again), then run the command again.' + (m.waitsFor === anchorFile ? ' --no-anchor makes the clips now, without a shared picture.' : '')));
  const loose = materials.filter((m) => m.unanchored).map((m) => warning(m.file, 'It was made without ' + (o.requests.some((r) => r.file === m.file && r.continues) ? 'the frame it should start from' : 'the anchor picture') + ': the generator was asked for its price only ("priceOnly": true in the request) while ' + m.waitsFor + ' waited for the user\'s agreement, and made the clip.', 'Look at it beside the other clips; when it does not match them, delete the file and run the command again once ' + m.waitsFor + ' exists.'));
  const asked = materials.filter((m) => m.confirm);
  const toConfirm = asked.length ? { toConfirm: { credits: asked.reduce((n, m) => n + (m.confirm?.credits ?? 0), 0), materials: asked.length } } : {};
  const clipMusic = sound.uses(o.requests);
  return { materials, credits: materials.reduce((n, m) => n + (m.credits ?? 0), 0), chargedCredits: materials.reduce((n, m) => n + (m.chargedCredits ?? 0), 0), problems: [...failed, ...held, ...loose, ...productProblems], ...(source && picture ? { anchor: { picture, from: source } } : {}), ...toConfirm, ...(said.length ? { notes: said } : {}), ...(clipMusic.length ? { clipMusic } : {}) };
};
