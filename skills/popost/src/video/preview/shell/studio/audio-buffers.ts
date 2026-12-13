/**
 * The decoded sounds of the Studio's player (audio.ts). A sound at its own speed is played from memory, on the audio
 * clock: the file is fetched and decoded once, and a start at any place in it is exact and immediate. An audio element
 * kept on the frame clock by setting its position cannot do that where a seek takes long: the seek itself puts the
 * element behind the clock again, it is sought again, and the sound comes out in repeated, broken pieces (Safari, with
 * a clip's own sound, which is its whole video file).
 *
 * - want(file) starts the download the first time it is asked; stateOf(file) says where it is. A file larger than
 *   FILE_BYTES, one the browser cannot decode and one that cannot be fetched are 'failed': the player uses an element
 *   for them.
 * - Decoded sound is large (stereo at 48 kHz: 23 MB a minute), so at most KEEP_BYTES of it stay; the ones the player
 *   asked for longest ago go first, never one it holds (held(file)).
 * - The URL is asked of fileUrl at the download, never kept: a host may hand out links that last minutes.
 */
import { fileUrl } from './ui';

/** The largest file fetched for decoding: clips and songs. Above it the element plays the file as it streams. */
export const FILE_BYTES = 48 * 1024 * 1024;
/** Decoded sound kept at once. */
export const KEEP_BYTES = 192 * 1024 * 1024;

export type BufferState = AudioBuffer | 'loading' | 'failed';

interface Entry { state: BufferState; used: number }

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
  let clock = 0;

  const trim = (): void => {
    const decoded = [...entries].filter((e): e is [string, Entry & { state: AudioBuffer }] => typeof e[1].state === 'object');
    let total = decoded.reduce((sum, [, e]) => sum + bytesOf(e.state), 0);
    for (const [file, e] of decoded.sort((a, b) => a[1].used - b[1].used)) {
      if (total <= KEEP_BYTES) return;
      if (held(file)) continue;
      total -= bytesOf(e.state); entries.delete(file);
    }
  };

  const load = async (file: string): Promise<AudioBuffer | undefined> => {
    const stop = new AbortController();
    const response = await fetch(fileUrl(file), { signal: stop.signal });
    const bytes = response.ok ? await capped(response, stop, FILE_BYTES) : undefined;
    return bytes ? context().decodeAudioData(bytes) : undefined;
  };

  const want = (file: string): void => {
    const known = entries.get(file);
    if (known) { known.used = ++clock; return; }
    const entry: Entry = { state: 'loading', used: ++clock };
    entries.set(file, entry);
    void load(file).catch(() => undefined).then((buffer) => {
      // Dropped while it loaded (the project changed): nothing to keep.
      if (entries.get(file) !== entry) return;
      entry.state = buffer && buffer.length > 0 ? buffer : 'failed';
      trim(); changed();
    });
  };

  return {
    want,
    stateOf: (file: string): BufferState | undefined => entries.get(file)?.state,
    /** Forgets the files that are not among these (a failed one is tried again if it comes back). */
    keepOnly: (files: ReadonlySet<string>): void => { for (const file of entries.keys()) if (!files.has(file)) entries.delete(file); },
    clear: (): void => entries.clear(),
  };
};
