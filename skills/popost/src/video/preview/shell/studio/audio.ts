import type { Store, View } from '../app';
import type { Resolved, ResolvedAudio } from '../../../types';
import { fileUrl } from './ui';
import { duckAt } from '../../../timeline/mix';
import { createBuffers, pieceOf, type BufferState, type Decoded, type Piece } from './audio-buffers';

/**
 * The project's sound in the Studio: one voice per sound of the timeline, made only near the playhead. A project of
 * dozens of sounds (a clip's own sound is its whole video file) loaded every file at once when it opened, and the tab
 * froze; now a sound's voice is made when the playhead is inside its place or about to enter it, and let go again
 * when the playhead is far away.
 *
 * A voice two seconds ahead is not enough for the sound itself to arrive, and a clip then played silent until it had.
 * So the sounds that start within AHEAD_SECONDS are fetched and decoded ahead (a few at a time, the nearest first),
 * and pressing play where the sound under the playhead has not arrived waits for it (ready(), at most HOLD_MS). Of a
 * clip's video file only the sound of the seconds the timeline uses is read (pieceFor, audio-buffers.ts).
 *
 * A voice is one of two kinds:
 * - decoded (the usual one): the sound is decoded once (audio-buffers.ts) and played from memory on the audio clock,
 *   started at the exact place the frame asks for. Nothing is sought while it plays; it is started again only when
 *   the playhead jumps (more than DRIFT_SECONDS between what is heard and the frame).
 * - element: an audio element kept near the frame clock by setting its position. Used where decoding does not fit:
 *   a sound at another speed (an element changes tempo and keeps pitch, as the render does; a decoded sound would
 *   change pitch), a file too large to decode, one the browser cannot decode. Its URL is asked of fileUrl when it is
 *   made, never kept from the opening: a host may hand out links that last minutes. A seek that takes long leaves the
 *   element behind the clock again, so after one it is given SEEK_REST_MS before the next while playing.
 */
/** An element is made this long before its sound starts, so that it has loaded when the playhead gets there. */
const LEAD_SECONDS = 2;
/** It is let go this far before its start or after its end, so a playhead going to and fro does not make it again and again. */
const KEEP_SECONDS = 4;

/** The files of the sounds starting within this long after the playhead are fetched and decoded ahead. */
export const AHEAD_SECONDS = 20;
/** Pressing play waits at most this long for the sound under the playhead. */
export const HOLD_MS = 4000;

/** More than this between what is heard and what the frame asks for: the playhead jumped, the voice follows. */
const DRIFT_SECONDS = 0.2;
/** While playing, an element is not sought again sooner than this after a seek. */
const SEEK_REST_MS = 1000;

interface ElementVoice { kind: 'element'; audio: HTMLAudioElement; gain: GainNode; source: MediaElementAudioSourceNode; sought: number }
/** node: the running source; at: the place in the file (seconds) it was at when the audio clock read 'clock'. */
interface DecodedVoice { kind: 'decoded'; gain: GainNode; node?: AudioBufferSourceNode; at?: { clock: number; place: number } }
type Voice = ElementVoice | DecodedVoice;

const keyOf = (a: ResolvedAudio): string => a.id + '\n' + a.src;
const fromSeconds = (a: ResolvedAudio): number => (a.from ? a.from.frame / a.from.fps : 0);

/** The frame a sound stops being heard: its place's end, or sooner where its file ends, once the file's length is known. */
const heardEnd = (a: ResolvedAudio, r: Resolved, seconds: number | undefined): number => {
  const end = a.end ?? r.frames;
  if (seconds === undefined) return end;
  return Math.min(end, a.start + Math.ceil(((seconds - fromSeconds(a)) / (a.speed ?? 1)) * r.canvas.fps));
};

/**
 * What the voice of a sound should do at this frame: be made (or kept), be kept if it is there, or go. A faster
 * preview reaches the sound sooner, so its voice is made as much earlier.
 */
const wantAt = (a: ResolvedAudio, r: Resolved, frame: number, seconds: number | undefined, previewSpeed = 1): 'make' | 'keep' | 'drop' => {
  const fps = r.canvas.fps, end = heardEnd(a, r, seconds);
  if (frame >= a.start - LEAD_SECONDS * fps * Math.max(1, previewSpeed) && frame < end) return 'make';
  return frame >= a.start - KEEP_SECONDS * fps && frame < end + KEEP_SECONDS * fps ? 'keep' : 'drop';
};

const silence = (voice: DecodedVoice): void => {
  const node = voice.node;
  voice.node = undefined; voice.at = undefined;
  if (!node) return;
  node.onended = null;
  try { node.stop(); } catch { /* never started */ }
  node.disconnect();
};

const release = (voice: Voice): void => {
  if (voice.kind === 'decoded') { silence(voice); voice.gain.disconnect(); return; }
  // preload none first: a host that resolves the link later must not start loading an element that is gone.
  voice.audio.pause(); voice.audio.preload = 'none'; voice.audio.removeAttribute('src'); voice.audio.load();
  voice.source.disconnect(); voice.gain.disconnect();
};

/** The level of a sound at the frame, as the render mixes it: a sound that gives way to speech is lowered on its spans (timeline/mix.ts). */
const levelAt = (a: ResolvedAudio, v: View): number => (v.muted ? 0 : 10 ** ((a.gain - duckAt(a.duck, v.frame)) / 20));
const insideAt = (a: ResolvedAudio, frame: number): boolean => frame >= a.start && (a.end === undefined || frame < a.end);
/** The place in its file (seconds) a sound is at on this frame. */
const placeAt = (a: ResolvedAudio, frame: number, fps: number): number => Math.max(0, ((frame - a.start) / fps) * (a.speed ?? 1) + fromSeconds(a));

/** Whether a sound is played decoded at this preview speed: only at its own speed, and only a file that could be decoded. */
export const decodedFits = (a: ResolvedAudio, previewSpeed: number, state: BufferState | undefined): boolean =>
  previewSpeed * (a.speed ?? 1) === 1 && state !== 'failed';

/** What a sound needs of its file: the seconds of a clip's video file that its place on the timeline uses, or a whole sound file. */
export const pieceFor = (a: ResolvedAudio, r: Resolved): Piece => {
  const from = fromSeconds(a);
  return pieceOf(a.src, from, from + (((a.end ?? r.frames) - a.start) / r.canvas.fps) * (a.speed ?? 1));
};

/** One decoded sound at the frame: heard from the frame's place in the file while the playhead is inside it and playing. */
const playDecoded = (voice: DecodedVoice, a: ResolvedAudio, v: View, r: Resolved, decoded: Decoded, context: AudioContext): void => {
  voice.gain.gain.value = levelAt(a, v);
  const place = placeAt(a, v.frame, r.canvas.fps), buffer = decoded.buffer;
  // Where that place is in what was decoded: the whole file, or the part of it the timeline uses.
  const local = Math.max(0, place - decoded.offset);
  // A file shorter than its place has been heard to its end: it is not struck again.
  const heard = v.playing && !v.muted && insideAt(a, v.frame) && place < decoded.length - 0.02 && local < buffer.duration - 0.02 && context.state === 'running';
  if (!heard) { silence(voice); return; }
  if (voice.node && voice.at && Math.abs(voice.at.place + (context.currentTime - voice.at.clock) - place) <= DRIFT_SECONDS) return;
  silence(voice);
  const node = context.createBufferSource();
  node.buffer = buffer; node.connect(voice.gain);
  node.onended = () => { if (voice.node === node) { voice.node = undefined; voice.at = undefined; node.disconnect(); } };
  node.start(0, local);
  voice.node = node; voice.at = { clock: context.currentTime, place };
};

/** One sound's element at the frame: its level, its place in its file, playing or not, as the render mixes it. */
const playElement = (voice: ElementVoice, a: ResolvedAudio, v: View, r: Resolved): void => {
  const audio = voice.audio;
  voice.gain.gain.value = levelAt(a, v);
  audio.playbackRate = v.speed * (a.speed ?? 1);
  // Not loaded yet: its length is unknown, so where it ends is too; loadedmetadata brings it back here.
  if (audio.readyState < HTMLMediaElement.HAVE_METADATA) return;
  const inside = insideAt(a, v.frame);
  const time = placeAt(a, v.frame, r.canvas.fps);
  // A file shorter than its place has been heard to its end: seeking there ends it, and play() on an ended sound starts it
  // again from its first sample, so a short effect was struck again and again for as long as its place lasted.
  const over = Number.isFinite(audio.duration) && time >= audio.duration - 0.02;
  const rested = !v.playing || audio.paused || performance.now() - voice.sought >= SEEK_REST_MS;
  const seek = (to: number): void => { audio.currentTime = to; voice.sought = performance.now(); };
  if (inside && !over && !audio.seeking && rested && Math.abs(audio.currentTime - time) > DRIFT_SECONDS) seek(time);
  // Before its place it waits on its first sample, so that it starts on time.
  else if (v.frame < a.start && !audio.seeking && Math.abs(audio.currentTime - fromSeconds(a)) > DRIFT_SECONDS) seek(fromSeconds(a));
  // Past its end it is left to finish by itself (a late start still plays its tail), never started again.
  if (v.playing && inside && !v.muted) { if (!over && audio.paused) void audio.play().catch(() => undefined); }
  else audio.pause();
};

/** The sounds that are fetched ahead at this frame, the farthest first: decoded ones that start within AHEAD_SECONDS. */
export const aheadOf = (audio: readonly ResolvedAudio[], frame: number, fps: number, previewSpeed: number, stateOf: (a: ResolvedAudio) => BufferState | undefined): ResolvedAudio[] =>
  audio.filter(a => a.start > frame && a.start <= frame + AHEAD_SECONDS * fps && decodedFits(a, previewSpeed, stateOf(a))).sort((a, b) => b.start - a.start);

export interface ProjectAudio {
  /** Called when play is pressed: undefined when the sound under the playhead is ready, else a promise that settles when it is (or after HOLD_MS). */
  ready(): Promise<void> | undefined;
}

export const mountProjectAudio = (store: Store): ProjectAudio => {
  /** piece: the key of what the voice plays (audio-buffers.ts), by which its decoded sound is held. */
  const voices = new Map<string, { voice: Voice; piece: string }>();
  /** The length of each file in seconds, learnt from an element or a decoded file and kept after it goes. */
  const lengths = new Map<string, number>();
  let context: AudioContext | undefined;
  let resuming = false;
  const theContext = (): AudioContext => (context ??= new AudioContext());
  const buffers = createBuffers(theContext, (piece) => [...voices.values()].some((held) => held.piece === piece), () => sync());
  const makeElement = (a: ResolvedAudio): ElementVoice => {
    const audio = new Audio(); audio.crossOrigin = 'anonymous'; audio.preload = 'auto';
    audio.addEventListener('loadedmetadata', () => { if (Number.isFinite(audio.duration)) lengths.set(a.src, audio.duration); sync(); });
    audio.src = fileUrl(a.src);
    const gain = theContext().createGain(), source = theContext().createMediaElementSource(audio);
    source.connect(gain).connect(theContext().destination);
    return { kind: 'element', audio, gain, source, sought: 0 };
  };
  const makeDecoded = (piece: Piece): DecodedVoice => {
    buffers.want(piece);
    const gain = theContext().createGain();
    gain.connect(theContext().destination);
    return { kind: 'decoded', gain };
  };
  const sync = (): void => {
    const v = store.get(); const r = v.state?.resolved;
    const wanted = new Map((r?.audio ?? []).map(a => [keyOf(a), a] as const));
    const stateOf = (a: ResolvedAudio): BufferState | undefined => (r ? buffers.stateOf(pieceFor(a, r).key) : undefined);
    buffers.keepOnly(new Set(r ? [...wanted.values()].map(a => pieceFor(a, r).key) : []));
    for (const [key, held] of voices) {
      const a = wanted.get(key);
      const kind = a && decodedFits(a, v.speed, stateOf(a)) ? 'decoded' : 'element';
      // A voice of the other kind (the preview speed changed, the file would not decode) is made again as the right one.
      if (!a || !r || held.piece !== pieceFor(a, r).key || held.voice.kind !== kind || wantAt(a, r, v.frame, lengths.get(a.src), v.speed) === 'drop') { release(held.voice); voices.delete(key); }
    }
    if (!r) return;
    // The farthest first, so the nearest is the one asked for last and is the last to be dropped for room.
    for (const a of aheadOf(r.audio ?? [], v.frame, r.canvas.fps, v.speed, stateOf)) buffers.want(pieceFor(a, r), a.start - v.frame, true);
    for (const [key, a] of wanted) {
      if (voices.has(key) || wantAt(a, r, v.frame, lengths.get(a.src), v.speed) !== 'make') continue;
      voices.set(key, { piece: pieceFor(a, r).key, voice: decodedFits(a, v.speed, stateOf(a)) ? makeDecoded(pieceFor(a, r)) : makeElement(a) });
    }
    // Decoded sound starts on the audio clock, so it waits for the context to run; sync comes back when it does.
    if (v.playing && context && context.state !== 'running' && !resuming) {
      resuming = true;
      void context.resume().then(() => { resuming = false; if (context?.state === 'running') sync(); }, () => { resuming = false; });
    }
    for (const [key, { voice }] of voices) {
      const a = wanted.get(key);
      if (!a) continue;
      if (voice.kind === 'element') { playElement(voice, a, v, r); continue; }
      buffers.want(pieceFor(a, r));
      const state = stateOf(a);
      if (typeof state !== 'object') continue;
      lengths.set(a.src, state.length);
      playDecoded(voice, a, v, r, state, theContext());
    }
  };
  store.subscribe((v, prev) => { if (v.state !== prev.state || v.frame !== prev.frame || v.playing !== prev.playing || v.muted !== prev.muted || v.speed !== prev.speed) sync(); });
  window.addEventListener('pagehide', () => { voices.forEach(({ voice }) => release(voice)); voices.clear(); buffers.clear(); void context?.close(); });
  /** The decoded sounds under the playhead whose files have not arrived. */
  const awaited = (): ResolvedAudio[] => {
    const v = store.get(), r = v.state?.resolved;
    if (!r || v.muted) return [];
    return (r.audio ?? []).filter(a => insideAt(a, v.frame) && v.frame < heardEnd(a, r, lengths.get(a.src)) && decodedFits(a, v.speed, buffers.stateOf(pieceFor(a, r).key)) && typeof buffers.stateOf(pieceFor(a, r).key) !== 'object');
  };
  return {
    ready: () => {
      // Inside the press itself: a browser lets sound start only from the user's own action.
      if (store.get().state?.resolved?.audio?.length) void theContext().resume().catch(() => undefined);
      sync();
      if (!awaited().length) return undefined;
      return new Promise<void>((done) => {
        const until = performance.now() + HOLD_MS;
        const look = (): void => { if (!awaited().length || performance.now() >= until) done(); else setTimeout(look, 50); };
        look();
      });
    },
  };
};
