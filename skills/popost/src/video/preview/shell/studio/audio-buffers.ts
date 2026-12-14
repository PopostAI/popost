/**
 * The decoded sounds of the Studio's player (audio.ts). A sound at its own speed is played from memory, on the audio
 * clock: the file is fetched and decoded once, and a start at any place in it is exact and immediate. An audio element
 * kept on the frame clock by setting its position cannot do that where a seek takes long: the seek itself puts the
 * element behind the clock again, it is sought again, and the sound comes out in repeated, broken pieces (Safari, with
 * a clip's own sound, which is its whole video file).
 *
 * - want(file, near) asks for a file; stateOf(file) says where it is. The one nearest the playhead downloads first
 *   (near: how far its sound is, 0 for one needed now): at most LOADS_AT_ONCE needed now at a time, and AHEAD_AT_ONCE
 *   of the later ones, which wait while one needed now is on its way, so that it has the whole connection. A file larger than FILE_BYTES, one the browser cannot decode and one
 *   that cannot be fetched are 'failed': the player uses an element for them.
 * - Decoded sound is large (stereo at 48 kHz: 23 MB a minute), so at most KEEP_BYTES of it stay; the ones the player
 *   asked for longest ago go first, never one it holds (held(file)). A file asked for ahead of its sound (ahead: true)
 *   is not fetched when its decoded size, known from an earlier load, no longer fits: it would be dropped at once and
 *   fetched again on every look.
 * - The bytes of a file are kept beside its decoded sound (bytes(file)): a clip with its own sound is one video file,
 *   and the picture of the clip plays from these bytes instead of downloading the file a second time (footage.ts).
 *   Two downloads of every clip were more than a slow connection carries while the video plays.
 * - The URL is asked of fileUrl at the download, never kept: a host may hand out links that last minutes.
 */
import { fileUrl } from './ui';

/** The largest file fetched for decoding: clips and songs. Above it the element plays the file as it streams. */
export const FILE_BYTES = 48 * 1024 * 1024;
/** Decoded sound kept at once. */
export const KEEP_BYTES = 192 * 1024 * 1024;
/** Files downloading at once: those needed now (near 0). */
export const LOADS_AT_ONCE = 3;
/** Files downloading at once ahead of their sound, and none while one needed now is on its way: they would share its connection. */
export const AHEAD_AT_ONCE = 2;

/** The type of a file by its ending, where the answer did not name one. */
const TYPES: Readonly<Record<string, string>> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

export type BufferState = AudioBuffer | 'loading' | 'failed';

interface Entry { state: BufferState; used: number; near: number; started: boolean; blob?: Blob; waiting: ((blob: Blob | undefined) => void)[] }

/** What a file was fetched as: its bytes for the picture, its decoded sound (undefined where it could not be decoded). */
interface Loaded { blob: Blob; buffer: AudioBuffer | undefined }

const bytesOf = (buffer: AudioBuffer): number => buffer.length * buffer.numberOfChannels * 4;

/** The bytes of a response, or undefined (and the download stopped) once they pass the limit. */
export const capped = async (response: Response, stop: AbortController, limit: number): Promise<ArrayBuffer | undefined> => {
  if (Number(response.headers.get('content-length') ?? 0) > limit || !response.body) { stop.abort(); return undefined; }
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.length;
    if (size > limit) { stop.abort(); return undefined; }
    parts.push(next.value);
  }
  const bytes = new Uint8Array(size);
  parts.reduce((at, part) => { bytes.set(part, at); return at + part.length; }, 0);
  return bytes.buffer;
};

/**
 * context: the player's AudioContext (made on first use). held: whether the player has a voice on this file now.
 * changed: called when a file has finished loading or failed, so the player looks again.
 */
export const createBuffers = (context: () => AudioContext, held: (file: string) => boolean, changed: () => void) => {
  const entries = new Map<string, Entry>();
  /** The decoded size of each file that was loaded once, kept after it is dropped. */
  const sizes = new Map<string, number>();
  let clock = 0, running = 0, pumping = false;

  const kept = (e: Entry): number => (typeof e.state === 'object' ? bytesOf(e.state) : 0) + (e.blob?.size ?? 0);
  const decodedBytes = (): number => [...entries.values()].reduce((sum, e) => sum + kept(e), 0);

  const trim = (): void => {
    const loaded = [...entries].filter(([, e]) => e.state !== 'loading');
    let total = loaded.reduce((sum, [, e]) => sum + kept(e), 0);
    for (const [file, e] of loaded.sort((a, b) => a[1].used - b[1].used)) {
      if (total <= KEEP_BYTES) return;
      if (held(file) || kept(e) === 0) continue;
      total -= kept(e); entries.delete(file);
    }
  };

  const load = async (file: string): Promise<Loaded | undefined> => {
    const stop = new AbortController();
    const response = await fetch(fileUrl(file), { signal: stop.signal });
    const bytes = response.ok ? await capped(response, stop, FILE_BYTES) : undefined;
    if (!bytes) return undefined;
    // Before decoding, which takes the bytes away. The type lets a video element play them.
    const type = response.headers.get('content-type') ?? '';
    const blob = new Blob([bytes], { type: /^(video|audio)\//.test(type) ? type : TYPES[file.split('.').pop()?.toLowerCase() ?? ''] ?? type });
    return { blob, buffer: await context().decodeAudioData(bytes).catch(() => undefined) };
  };

  /** Starts the waiting files, the nearest first: the ones needed now, then the later ones once those have arrived. */
  const pump = (): void => {
    for (;;) {
      const next = [...entries].filter(([, e]) => !e.started).sort((a, b) => a[1].near - b[1].near)[0];
      if (!next) return;
      const [file, entry] = next;
      const urgent = [...entries.values()].some((e) => e.started && e.state === 'loading' && e.near === 0);
      if (running >= (entry.near === 0 ? LOADS_AT_ONCE : urgent ? 0 : AHEAD_AT_ONCE)) return;
      entry.started = true; running++;
      void load(file).catch(() => undefined).then((loaded) => {
        running--;
        const buffer = loaded?.buffer;
        entry.state = buffer && buffer.length > 0 ? buffer : 'failed';
        entry.blob = loaded?.blob;
        entry.waiting.splice(0).forEach((tell) => tell(entry.blob));
        // Dropped while it loaded (the project changed): nothing to keep.
        if (entries.get(file) === entry) {
          sizes.set(file, kept(entry));
          trim(); changed();
        }
        pump();
      });
    }
  };

  const want = (file: string, near = 0, ahead = false): void => {
    const known = entries.get(file);
    if (known) { known.used = ++clock; known.near = near; return; }
    if (ahead && decodedBytes() + (sizes.get(file) ?? 0) > KEEP_BYTES) return;
    entries.set(file, { state: 'loading', used: ++clock, near, started: false, waiting: [] });
    // After the caller's look is over: it asks for several files in one go, and the nearest of them all starts first.
    if (!pumping) { pumping = true; queueMicrotask(() => { pumping = false; pump(); }); }
  };

  /** The bytes of a file once it has arrived; undefined for one that could not be fetched or is too large. */
  const bytes = (file: string, near = 0): Promise<Blob | undefined> => {
    want(file, near);
    const entry = entries.get(file);
    if (!entry || entry.state !== 'loading') return Promise.resolve(entry?.blob);
    return new Promise((tell) => { entry.waiting.push(tell); });
  };

  return {
    want, bytes,
    /** Whether the bytes of a file are here now. */
    arrived: (file: string): boolean => Boolean(entries.get(file)?.blob),
    stateOf: (file: string): BufferState | undefined => entries.get(file)?.state,
    /** Forgets the files that are not among these (a failed one is tried again if it comes back). */
    keepOnly: (files: ReadonlySet<string>): void => { for (const file of entries.keys()) if (!files.has(file)) entries.delete(file); },
    clear: (): void => entries.clear(),
  };
};
