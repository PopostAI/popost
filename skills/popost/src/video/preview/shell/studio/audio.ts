import type { Store, View } from '../app';
import type { Resolved, ResolvedAudio } from '../../../types';
import { fileUrl } from './ui';
import { duckAt } from '../../../timeline/mix';

/**
 * The project's sound in the Studio: one audio element per sound of the timeline, made only near the playhead. A
 * project of dozens of sounds (a clip's own sound is its whole video file) loaded every file at once when it opened,
 * and the tab froze; now a sound's element is made when the playhead is inside its place or about to enter it, and let
 * go again when the playhead is far away. Its URL is asked of fileUrl when it is made, never kept from the opening: a
 * host may hand out links that last minutes.
 */
/** An element is made this long before its sound starts, so that it has loaded when the playhead gets there. */
const LEAD_SECONDS = 2;
/** It is let go this far before its start or after its end, so a playhead going to and fro does not make it again and again. */
const KEEP_SECONDS = 4;

interface Voice { audio: HTMLAudioElement; gain: GainNode; source: MediaElementAudioSourceNode }

const keyOf = (a: ResolvedAudio): string => a.id + '\n' + a.src;
const fromSeconds = (a: ResolvedAudio): number => (a.from ? a.from.frame / a.from.fps : 0);

/** The frame a sound stops being heard: its place's end, or sooner where its file ends, once the file's length is known. */
const heardEnd = (a: ResolvedAudio, r: Resolved, seconds: number | undefined): number => {
  const end = a.end ?? r.frames;
  if (seconds === undefined) return end;
  return Math.min(end, a.start + Math.ceil(((seconds - fromSeconds(a)) / (a.speed ?? 1)) * r.canvas.fps));
};

/** What the element of a sound should do at this frame: be made (or kept), be kept if it is there, or go. */
const wantAt = (a: ResolvedAudio, r: Resolved, frame: number, seconds: number | undefined): 'make' | 'keep' | 'drop' => {
  const fps = r.canvas.fps, end = heardEnd(a, r, seconds);
  if (frame >= a.start - LEAD_SECONDS * fps && frame < end) return 'make';
  return frame >= a.start - KEEP_SECONDS * fps && frame < end + KEEP_SECONDS * fps ? 'keep' : 'drop';
};

const release = (voice: Voice): void => {
  // preload none first: a host that resolves the link later must not start loading an element that is gone.
  voice.audio.pause(); voice.audio.preload = 'none'; voice.audio.removeAttribute('src'); voice.audio.load();
  voice.source.disconnect(); voice.gain.disconnect();
};

/** One sound's element at the frame: its level, its place in its file, playing or not, as the render mixes it. */
const play = (voice: Voice, a: ResolvedAudio, v: View, r: Resolved): void => {
  const audio = voice.audio;
  // The layers of the mix as the render makes them: a sound that gives way to speech is lowered on its spans (timeline/mix.ts).
  voice.gain.gain.value = v.muted ? 0 : 10 ** ((a.gain - duckAt(a.duck, v.frame)) / 20);
  audio.playbackRate = v.speed * (a.speed ?? 1);
  // Not loaded yet: its length is unknown, so where it ends is too; loadedmetadata brings it back here.
  if (audio.readyState < HTMLMediaElement.HAVE_METADATA) return;
  const inside = v.frame >= a.start && (a.end === undefined || v.frame < a.end);
  const time = Math.max(0, (v.frame / r.canvas.fps - a.start / r.canvas.fps) * (a.speed ?? 1) + fromSeconds(a));
  // A file shorter than its place has been heard to its end: seeking there ends it, and play() on an ended sound starts it
  // again from its first sample, so a short effect was struck again and again for as long as its place lasted.
  const over = Number.isFinite(audio.duration) && time >= audio.duration - 0.02;
  if (inside && !over && !audio.seeking && Math.abs(audio.currentTime - time) > 0.2) audio.currentTime = time;
  // Before its place it waits on its first sample, so that it starts on time.
  else if (v.frame < a.start && !audio.seeking && Math.abs(audio.currentTime - fromSeconds(a)) > 0.2) audio.currentTime = fromSeconds(a);
  // Past its end it is left to finish by itself (a late start still plays its tail), never started again.
  if (v.playing && inside && !v.muted) { if (!over && audio.paused) void audio.play().catch(() => undefined); }
  else audio.pause();
};

export const mountProjectAudio = (store: Store): void => {
  const voices = new Map<string, Voice>();
  /** The length of each file in seconds, learnt from an element and kept after it goes. */
  const lengths = new Map<string, number>();
  let context: AudioContext | undefined;
  const make = (a: ResolvedAudio): Voice => {
    context ??= new AudioContext();
    const audio = new Audio(); audio.crossOrigin = 'anonymous'; audio.preload = 'auto';
    audio.addEventListener('loadedmetadata', () => { if (Number.isFinite(audio.duration)) lengths.set(a.src, audio.duration); sync(); });
    audio.src = fileUrl(a.src);
    const gain = context.createGain(), source = context.createMediaElementSource(audio);
    source.connect(gain).connect(context.destination);
    return { audio, gain, source };
  };
  const sync = (): void => {
    const v = store.get(); const r = v.state?.resolved;
    const wanted = new Map((r?.audio ?? []).map(a => [keyOf(a), a] as const));
    for (const [key, voice] of voices) {
      const a = wanted.get(key);
      if (!a || !r || wantAt(a, r, v.frame, lengths.get(a.src)) === 'drop') { release(voice); voices.delete(key); }
    }
    if (!r) return;
    for (const [key, a] of wanted) if (!voices.has(key) && wantAt(a, r, v.frame, lengths.get(a.src)) === 'make') voices.set(key, make(a));
    if (v.playing && context?.state === 'suspended') void context.resume().catch(() => undefined);
    for (const [key, voice] of voices) { const a = wanted.get(key); if (a) play(voice, a, v, r); }
  };
  store.subscribe((v, prev) => { if (v.state !== prev.state || v.frame !== prev.frame || v.playing !== prev.playing || v.muted !== prev.muted || v.speed !== prev.speed) sync(); });
  window.addEventListener('pagehide', () => { voices.forEach(release); voices.clear(); void context?.close(); });
};
