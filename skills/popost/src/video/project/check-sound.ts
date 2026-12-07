import { generatedClip, uploadedSound } from '../native-audio';
/**
 * What the sound of a project is held to once its files are at hand (the build step, so render, preview and check all
 * ask): the voice-over never speaks while the person of a clip speaks, and in a project made from a reference every
 * audio track has a record of where its sound came from: the voice template fill --speak mixed, generated music, or a
 * file the user gave (music/provenance.ts). An audio track written into video.json by hand with a file of another
 * origin (a narration put together with other tools, the reference's own sound) is refused. A video with music has it
 * to its end, unless its music plan says it ends without on purpose (musicEnding, a warning). A bed follows the music
 * breaks its plan records (musicBreakGaps, a warning).
 */
import { sha256 } from '../../core/util';
import type { Runtime } from '../../runtime';
import { clipMusicExceptions, effectRecorded, readMusicPlan, recordedMusicSeconds, SOUND_FIX, soundSource } from '../music/provenance';
import { breaksSaid, type MusicBreak } from '../sound/breaks';
import { overlapOf } from '../timeline/mix';
import { materialSrc, type FootageTable } from '../timeline/resolve';
import type { Problem, Project, Resolved } from '../types';
import { audioSeconds } from '../voice/index';
import { error, warning } from './check-common';
import { replicationSoundSource } from '../replication/audio-provenance';

/** The record beside the voice a spoken fill mixed (retarget/speak.ts): <voice file>.mix.json with the file's hash. */
export const VOICE_RECEIPT = '.mix.json';
/** The files that say a project was made from a reference (template fill, retarget). */
const FROM_REFERENCE = ['reference.facts.json', 'reference.measure.json'];

export const writeVoiceReceipt = async (rt: Runtime, file: string, lines: number): Promise<void> =>
  rt.fs.writeFile(file + VOICE_RECEIPT, JSON.stringify({ version: 1, tool: 'popost video --speak', lines, audioSha256: sha256(await rt.fs.readFile(file)) }, null, 2) + '\n');

const voiceMixed = async (rt: Runtime, file: string): Promise<boolean> => {
  const receipt = await rt.fs.readText(file + VOICE_RECEIPT).then((t) => JSON.parse(t) as { audioSha256?: unknown }, () => undefined);
  return receipt !== undefined && receipt.audioSha256 === (await rt.fs.readFile(file).then(sha256, () => undefined));
};

const seconds = (frame: number, fps: number): string => (frame / fps).toFixed(2) + ' s';

/** The voice-over's lines against the lines people say in clips: one speech at a time. */
export const speechOverlap = (r: Resolved): Problem[] => {
  const s = r.speech;
  if (!s?.voice.length) return [];
  return s.dialogue.flatMap((d): Problem[] => {
    const hit = overlapOf(s.voice, d.spans);
    if (!hit) return [];
    const [voice, line] = hit, fps = r.canvas.fps;
    return [error('tracks.' + d.id.replace(/\.audio$/, ''), 'The voice-over speaks from ' + seconds(voice[0], fps) + ' to ' + seconds(voice[1], fps) + ' while the person of the clip speaks (' + seconds(line[0], fps) + ' to ' + seconds(line[1], fps) + '): two speeches are heard at once.',
      'Leave the voice-over\'s line of that beat empty, or move it to a beat in which nobody speaks; a line a person says on camera belongs to the clip alone.')];
  });
};

const overlap = (a: readonly [number, number], b: readonly [number, number]): [number, number] | undefined => {
  const span: [number, number] = [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
  return span[1] > span[0] ? span : undefined;
};

/**
 * One music source at any moment (video-sound.md, R2 and R4). The video's music track gives way by itself to a clip
 * that brings music (timeline/mix.ts), so what is refused is what the mix cannot settle: two music tracks at once, a
 * music track whose "gain" keeps it up under such a clip, and two clips with music heard together.
 */
export const musicOverlap = (r: Resolved): Problem[] => {
  const m = r.music;
  if (!m) return [];
  const fps = r.canvas.fps, out: Problem[] = [];
  const said = (s: readonly [number, number]): string => seconds(s[0], fps) + ' to ' + seconds(s[1], fps);
  m.tracks.forEach((a, i) => m.tracks.slice(i + 1).forEach((b) => {
    const hit = overlap(a.span, b.span);
    if (hit) out.push(error('tracks.' + b.id, 'Two music tracks are heard at once from ' + said(hit) + ' ("' + a.id + '" and "' + b.id + '"): a video has one music source at any moment.', 'Keep one bed for the whole video; when the music changes on purpose, end one track ("during") where the next begins.'));
  }));
  for (const c of m.clips) {
    const id = c.id.replace(/\.audio$/, '');
    for (const t of m.tracks.filter((x) => x.fixed)) {
      const hit = overlap(c.span, t.span);
      if (hit) out.push(error('tracks.' + t.id, 'The music track "' + t.id + '" keeps its level ("gain") from ' + said(hit) + ' while "' + id + '" brings ' + (c.exhibit ? 'its own sound as an exhibit' : 'music of its own') + ': two musics are heard at once.', 'Remove "gain" from the music track: it then gives way for the clip and comes back after it. Or make the clip\'s sound "ambience" or "silent" where it should not bring its own.'));
    }
  }
  m.clips.forEach((a, i) => m.clips.slice(i + 1).forEach((b) => {
    const hit = overlap(a.span, b.span);
    if (hit) out.push(error('tracks.' + b.id.replace(/\.audio$/, ''), 'Two clips that bring music of their own are heard at once from ' + said(hit) + ' ("' + a.id.replace(/\.audio$/, '') + '" and "' + b.id.replace(/\.audio$/, '') + '").', 'Give one of them "sound": "silent" (or "audio": false) for that stretch.'));
  }));
  return out;
};

/**
 * Music inside a clip rests on a recorded basis (R4): every clip made with music names an exception the project's
 * music plan records for it (or for the whole video). Music that changes by segment (b) lets the bed give way under
 * those clips (the mix does it); recorded for the whole video, like one continuous clip (a), it leaves no room for a
 * bed at all.
 */
export const clipMusicRecords = async (rt: Runtime, dir: string, r: Resolved): Promise<Problem[]> => {
  const recorded = await clipMusicExceptions(rt, dir);
  const name = (id: string): string => id.replace(/\.audio$/, '');
  const carrying = (r.music?.clips ?? []).filter((c) => !c.exhibit && c.basis);
  const out = carrying.filter((c) => c.basis !== 'model-native' && !recorded.some((e) => e.basis === c.basis && (e.clip === c.file || e.clip === 'all'))).map((c) =>
    error('tracks.' + name(c.id), 'The clip of "' + name(c.id) + '" (' + c.file + ') was made with music of its own ("' + c.basis + '"), and the project\'s music plan records no such exception for it.',
      'Record what it rests on and show it to the user with the plan: popost video music plan --project <dir> --clip-music ' + c.file + ' --basis ' + c.basis + ' --why "<the reference reading, or the user\'s words>". Or use the clip without its sound ("soundMode": "silent").'));
  const whole = recorded.find((e) => e.clip === 'all' && (e.basis === 'single-clip' || e.basis === 'per-segment'));
  const bed = r.music?.tracks[0];
  if (whole && bed)
    out.push(error('tracks.' + bed.id, 'The music plan records "' + whole.basis + '" for the whole video (' + (whole.basis === 'single-clip' ? 'one continuous clip keeps its own soundtrack' : 'the music changes with its segments') + '), and the video has a music track as well.', 'Remove the music track: such a video has no bed. Or drop the exception (popost video music plan --project <dir> --drop-clip-music all) when the plan changed.'));
  return out;
};

/**
 * Speaking clips join by hard cuts. A transition mixes two pictures and takes time; over a spoken word it shows a
 * mouth that is half another picture. Refused: a transition whose frames lie on a line a person says on camera.
 */
export const speakingCuts = (r: Resolved): Problem[] => {
  const dialogue = r.speech?.dialogue ?? [];
  if (!dialogue.length) return [];
  return r.segments.flatMap((s): Problem[] => {
    const t = s.transition;
    if (!t) return [];
    const during: [number, number] = [t.a, t.a + t.frames];
    const hit = dialogue.flatMap((d) => d.spans.map((span) => overlap(span, during))).find((x) => x !== undefined);
    return hit ? [error('segments.' + s.id + '.in', 'The ' + t.kind + ' into "' + s.id + '" (' + seconds(during[0], r.canvas.fps) + ' to ' + seconds(during[1], r.canvas.fps) + ') lies over words a person says on camera.', 'Join speaking clips by a hard cut ("transition": "cut"), or cut where nobody speaks. The sound of a line may run on under the next picture instead: an audio track with "bed": true over that span (video-sound.md, "Sound that runs past its picture").')] : [];
  });
};

interface SpeechUse {
  id: string;
  start: number;
  end: number;
  sourceStart: number;
  sourceEnd: number;
}

/** Check what the mix actually plays, including native audio that runs under another picture as a bed. */
export const nativeSpeechSplices = (r: Resolved, project: Project, footage: FootageTable): Problem[] => {
  const dialogue = new Set(r.speech?.dialogue.map((d) => d.id));
  const fps = r.canvas.fps;
  const bySource = new Map<string, SpeechUse[]>();
  for (const a of r.audio) {
    if (!dialogue.has(a.id)) continue;
    const sourceStart = a.from ? a.from.frame / a.from.fps : 0;
    const end = Math.min(a.end ?? r.frames, r.frames);
    const use = { id: a.id, start: a.start, end, sourceStart, sourceEnd: sourceStart + (end - a.start) / fps * (a.speed ?? 1) };
    const uses = bySource.get(a.src);
    if (uses) uses.push(use);
    else bySource.set(a.src, [use]);
  }
  const observations = new Map(project.materials.flatMap((m) => {
    const f = footage[m.id];
    return m.kind === 'video' && m.file && f && !('error' in f) && f.speechObserved && f.speech?.length
      ? [[materialSrc(m), { fps: f.fps, spans: f.speech }] as const]
      : [];
  }));
  return [...bySource].flatMap(([src, uses]) => {
    const observed = observations.get(src);
    return observed ? uses.flatMap((use) => speechSpliceProblems(r, src, use, uses, observed)) : [];
  });
};

const speechSpliceProblems = (r: Resolved, src: string, use: SpeechUse, uses: SpeechUse[],
  observed: { fps: number; spans: readonly [number, number][] }): Problem[] => {
  // A visual split can round its source offset to the nearest frame without changing the recording.
  const tolerance = 1 / observed.fps + 1e-6;
  const id = use.id.replace(/\.audio$/, '');
  const at = (r.segments.some((s) => s.id === id) ? 'segments.' : 'tracks.') + id;
  const problem = (edge: 'starts' | 'ends', frame: number, source: number, span: [number, number]): Problem =>
    warning(at, 'Native audio ' + edge + ' inside observed speech at ' + seconds(frame, r.canvas.fps) +
      ' ("' + src + '", ' + source.toFixed(2) + ' s in the source, within ' + span[0].toFixed(2) +
      '–' + span[1].toFixed(2) + ' s).',
    'Move the audio cut into a pause, keep this take audible across the picture cut, or fit the spoken take to the window and retime its captions.');
  const within = (time: number) => observed.spans.find(([s, e]) => time > s + 1e-6 && time < e - 1e-6);
  const before = uses.some((u) => u.end === use.start && Math.abs(u.sourceEnd - use.sourceStart) <= tolerance);
  const after = uses.some((u) => u.start === use.end && Math.abs(u.sourceStart - use.sourceEnd) <= tolerance);
  const start = before ? undefined : within(use.sourceStart);
  const end = after ? undefined : within(use.sourceEnd);
  return [
    ...(start ? [problem('starts', use.start, use.sourceStart, start)] : []),
    ...(end ? [problem('ends', use.end, use.sourceEnd, end)] : []),
  ];
};

/** Every audio track of a project made from a reference names a sound with a record; dir: the project directory. */
export const soundRecords = async (rt: Runtime, dir: string, project: Project): Promise<Problem[]> => {
  const made = await Promise.all(FROM_REFERENCE.map((f) => rt.fs.stat(rt.path.join(dir, f))));
  if (!made.some(Boolean)) return [];
  const out: Problem[] = [];
  for (const t of project.tracks) {
    if (t.type !== 'audio' || t.bed) continue;
    const file = project.materials.find((m) => m.id === t.material)?.file;
    if (!file) continue;
    const full = rt.path.resolve(dir, file);
    // A missing file is the project check's to report.
    if (!(await rt.fs.stat(full)) || (await voiceMixed(rt, full)) || (await soundSource(rt, full, dir))) continue;
    // An effect (role "sfx") plays a file with the record of the command that brought it in (music/provenance.ts).
    if (t.role === 'sfx' && await effectRecorded(rt, full)) continue;
    if (t.role === 'voice' && t.lines?.length && await replicationSoundSource(rt, dir, file) === 'registered-voice') continue;
    out.push(t.role === 'sfx'
      ? error('tracks.' + t.id, 'The effect "' + t.id + '" plays "' + file + '", which has no record of where it came from (' + rt.path.basename(file) + '.sfx.json, or the file changed after it was written).', 'Bring the effect in from the effects catalogue (popost video sfx get), which writes its record; or use a sound file the user gave (popost video music own).')
      : error('tracks.' + t.id, 'The audio track "' + t.id + '" plays "' + file + '", which has no record of where it came from: it is neither the voice template fill --speak mixed, nor generated music, nor a sound file the user gave.', SOUND_FIX));
  }
  return out;
};

/** Seconds of the end of a video that its music may leave without: the fade of a track cut to the video, frame rounding. */
export const MUSIC_TAIL_SECONDS = 1;

/** A music track's file and its length in seconds (undefined when it could not be read). */
export interface MusicFile { file: string; seconds?: number }

/** The frame on which a music track stops being heard: the end of its span, or where its file runs out before that. */
const heardUntil = (r: Resolved, track: { id: string; span: [number, number] }, f: MusicFile | undefined): { end: number; ranOut: boolean } => {
  const a = r.audio.find((x) => x.id === track.id);
  if (!a || f?.seconds === undefined) return { end: track.span[1], ranOut: false };
  const skipped = a.from ? a.from.frame / a.from.fps : 0;
  const runsOut = a.start + Math.round(((f.seconds - skipped) / (a.speed ?? 1)) * r.canvas.fps);
  return runsOut < track.span[1] ? { end: runsOut, ranOut: true } : { end: track.span[1], ranOut: false };
};

/**
 * A video with music has it to its end: a warning when the last music (a music track, or a clip that brings its own)
 * is heard more than MUSIC_TAIL_SECONDS before the video ends, because a file ran out (a generated track came back
 * shorter, the video became longer) or a track's span ends early. files: each music track's file, by track id.
 */
export const musicEnding = (r: Resolved, files: ReadonlyMap<string, MusicFile>): Problem[] => {
  const tracks = r.music?.tracks ?? [];
  if (!tracks.length) return [];
  const fps = r.canvas.fps;
  const heard = tracks.map((t) => ({ id: t.id, ...heardUntil(r, t, files.get(t.id)) }));
  const last = heard.reduce((a, b) => (b.end > a.end ? b : a));
  const end = Math.max(last.end, ...(r.music?.clips ?? []).map((c) => c.span[1]));
  const gap = (r.frames - end) / fps;
  if (!(gap > MUSIC_TAIL_SECONDS)) return [];
  const f = files.get(last.id);
  const why = last.end < end ? '' : last.ranOut && f ? ' (the file "' + f.file + '" of track "' + last.id + '" is ' + (f.seconds ?? 0).toFixed(2) + ' s long)' : ' (track "' + last.id + '" ends there)';
  return [warning('tracks.' + last.id, 'The music ends at ' + (end / fps).toFixed(2) + ' s, ' + gap.toFixed(2) + ' s before the video ends (' + (r.frames / fps).toFixed(2) + ' s): its last ' + gap.toFixed(2) + ' s have no music' + why + '.',
    'Give the video music to its end: a longer track (popost video music make with a larger --seconds is a new order, priced and agreed anew; or a longer file of the user\'s), or end the video with the music (shorten its last segment by ' + gap.toFixed(2) + ' s). When the video ends without music on purpose (the reference does, or the user asked), record it: popost video music plan --project <dir> --silent-end "<the words of the reading or of the user>".')];
};

/** The file of an audio track of the project, as video.json names it. */
const trackFile = (project: Project, id: string): string | undefined => {
  const t = project.tracks.find((x) => x.id === id);
  return t?.type === 'audio' ? project.materials.find((m) => m.id === t.material)?.file : undefined;
};

/**
 * musicEnding for a project directory: the length of a generated track from its receipt (music make measured the file
 * it wrote), else measured here; nothing when the music plan records a silent end.
 */
export const musicEndingProblems = async (rt: Runtime, dir: string, project: Project, r: Resolved): Promise<Problem[]> => {
  const tracks = r.music?.tracks ?? [];
  if (!tracks.length || (await readMusicPlan(rt, dir))?.silentEnd) return [];
  const files = await Promise.all(tracks.map(async (t): Promise<[string, MusicFile] | undefined> => {
    const file = trackFile(project, t.id);
    if (!file) return undefined;
    const full = rt.path.resolve(dir, file);
    const seconds = (await recordedMusicSeconds(rt, full)) ?? (await audioSeconds(rt, full).catch(() => undefined));
    return [t.id, { file, ...(seconds !== undefined ? { seconds } : {}) }];
  }));
  return musicEnding(r, new Map(files.filter((x): x is [string, MusicFile] => x !== undefined)));
};

/**
 * The bed follows the reference's music breaks (sound/breaks.ts): a warning when there are breaks to follow and the
 * music tracks have fewer gaps than there are breaks. Only their number is compared, not their times: a fill re-timed
 * to its spoken lines moves the gaps with the shots.
 */
export const musicBreakGaps = (r: Resolved, project: Project, breaks: readonly MusicBreak[]): Problem[] => {
  const tracks = r.music?.tracks ?? [];
  const bed = tracks[0];
  if (!breaks.length || !bed) return [];
  const gaps = tracks.reduce((n, t) => { const x = project.tracks.find((y) => y.id === t.id); return n + (x?.type === 'audio' ? x.gaps?.length ?? 0 : 0); }, 0);
  if (gaps >= breaks.length) return [];
  const example = JSON.stringify(breaks.map((b) => [b.from, b.to]));
  return [warning('tracks.' + bed.id, 'The reference\'s music stops ' + breaks.length + (breaks.length === 1 ? ' time' : ' times') + ' (' + breaksSaid(breaks) + ', seconds of the reference) and the music plan follows it, but the music track has ' + (gaps ? 'only ' + gaps + ' "gaps"' : 'no "gaps"') + ': the bed plays straight through those stops.',
    'Run template fill again: it writes the gaps from the music plan, moved with the shots when the video is re-timed. Or add "gaps": ' + example + ' to the music track (seconds of this video: the reference\'s times when the video keeps its timing). When the bed should play straight through, record it: popost video music plan --project <dir> --breaks none.')];
};

/** musicBreakGaps for a project directory: the breaks its music plan records, unless it turns them off. */
export const musicBreakProblems = async (rt: Runtime, dir: string, project: Project, r: Resolved): Promise<Problem[]> => {
  if (!r.music?.tracks.length) return [];
  const plan = await readMusicPlan(rt, dir);
  return plan && !plan.breaksOff && plan.music !== 'none' ? musicBreakGaps(r, project, plan.breaks ?? []) : [];
};


/** Independent audio may cover non-AI spans in mixed projects, never replace generated clip sound. */
export const nativeAudioRecords = async (rt: Runtime, dir: string, project: Project, r: Resolved): Promise<Problem[]> => {
  const native: [number, number][] = [];
  const add = async (id: string, start: number, end: number): Promise<void> => {
    const file = project.materials.find(m => m.id === id)?.file;
    if (file && await generatedClip(rt, dir, file)) native.push([start, end]);
  };
  for (const segment of r.segments) if (segment.base.kind === 'video') await add(segment.base.play.material, segment.start, segment.end);
  for (const item of r.items) if (item.play) await add(item.play.material, item.start, item.end);
  if (!native.length) return [];
  const out: Problem[] = [];
  for (const track of project.tracks) {
    if (track.type !== 'audio' || track.role === 'sfx') continue;
    const file = project.materials.find(m => m.id === track.material)?.file;
    if (!file || await generatedClip(rt, dir, file) || await uploadedSound(rt, rt.path.resolve(dir, file))) continue;
    const resolved = r.audio.find(a => a.id === track.id);
    if (!resolved) continue;
    // Voice lines and explicit gaps are audible windows; the padded mixed file need not speak throughout.
    const spans: [number, number][] = track.role === 'voice' && r.speech?.voice.length ? r.speech.voice : [[resolved.start, resolved.end ?? r.frames]];
    const audible = spans.flatMap(span => {
      let windows: [number, number][] = [span];
      for (const gap of track.gaps ?? []) {
        const a = Math.round(gap[0] * r.canvas.fps), b = Math.round(gap[1] * r.canvas.fps);
        windows = windows.flatMap(([from, to]): [number, number][] => {
          const parts: [number, number][] = [];
          if (from < Math.min(to, a)) parts.push([from, Math.min(to, a)]);
          if (Math.max(from, b) < to) parts.push([Math.max(from, b), to]);
          return parts;
        });
      }
      return windows;
    });
    if (audible.some(span => native.some(n => overlap(span, n)))) out.push(error('tracks.' + track.id,
      'Independent audio overlaps AI-generated video. Its speech and soundtrack must stay native.',
      'Use a verified user-uploaded audio file, or restrict this track to non-AI spans with during/at/gaps. Do not replace model speech with TTS or model music with the standalone music service.'));
  }
  return out;
};
