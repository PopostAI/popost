/**
 * The decoded sounds of the Studio's player (audio.ts). A sound at its own speed is played from memory, on the audio
 * clock: it is fetched and decoded once, and a start at any place in it is exact and immediate. An audio element
 * kept on the frame clock by setting its position cannot do that where a seek takes long: the seek itself puts the
 * element behind the clock again, it is sought again, and the sound comes out in repeated, broken pieces (Safari, with
 * a clip's own sound, which is its whole video file).
 *
 * - A piece is what one sound of the timeline needs: a whole sound file, or the seconds a clip uses of its video
 *   file. A clip's file is many megabytes of picture; downloading all of it for its sound kept the clip silent for as
 *   long as that took. Only the sound of the used seconds is read from it (mp4-sound.ts, ranged requests); a file that
 *   reader does not apply to, or a server that does not answer ranges, is fetched whole as a sound file is.
 * - want(piece, near) asks for a piece; stateOf(key) says where it is. The one nearest the playhead downloads first
 *   (near: how far its sound is, 0 for one needed now): at most LOADS_AT_ONCE needed now at a time, and AHEAD_AT_ONCE
 *   of the later ones, which wait while one needed now is on its way, so that it has the whole connection. A file
 *   larger than FILE_BYTES, one the browser cannot decode and one that cannot be fetched are 'failed': the player
 *   uses an element for them.
 * - Decoded sound is large (stereo at 48 kHz: 23 MB a minute), so at most KEEP_BYTES of it stay; the ones the player
 *   asked for longest ago go first, never one it holds (held(key)). A piece asked for ahead of its sound (ahead: true)
 *   is not fetched when its decoded size, known from an earlier load, no longer fits: it would be dropped at once and
 *   fetched again on every look.
 * - The URL is asked of fileUrl at the download, never kept: a host may hand out links that last minutes.
 */
import { fileUrl } from './ui';
import { mp4Sound, type ReadRange } from './mp4-sound';

/** The largest file fetched whole for decoding: sound files, and clips the ranged reader does not apply to. */
export const FILE_BYTES = 48 * 1024 * 1024;
/** Decoded sound kept at once. */
export const KEEP_BYTES = 192 * 1024 * 1024;
/** Pieces downloading at once: those needed now (near 0). */
export const LOADS_AT_ONCE = 3;
/** Pieces downloading at once ahead of their sound, and none while one needed now is on its way: they would share its connection. */
export const AHEAD_AT_ONCE = 2;

/** What a sound needs of a file. part: the seconds of a video file whose sound is read by itself. */
export interface Piece { key: string; file: string; part?: { from: number; to: number } }

/** A decoded piece. offset: where the buffer starts in the file's sound; length: the length of the file's whole sound (seconds). */
export interface Decoded { buffer: AudioBuffer; offset: number; length: number }

export type BufferState = Decoded | 'loading' | 'failed';

interface Entry { state: BufferState; used: number; near: number; started: boolean }

const bytesOf = (decoded: Decoded): number => decoded.buffer.length * decoded.buffer.numberOfChannels * 4;

/** Files whose sound can be read by itself. */
const PARTED = /\.(mp4|m4v|mov)$/i;

/** The piece of a sound: the used seconds of a clip's video file, or the whole of any other file. */
export const pieceOf = (file: string, from: number, to: number): Piece =>
  PARTED.test(file) && to > from ? { key: file + '\n' + from.toFixed(2) + '\n' + to.toFixed(2), file, part: { from, to } } : { key: file, file };

/**
 * Reads spans of a file with ranged requests; an answer that is not the span asked for (a server without ranges) is an
 * error. A host may answer the file's address with a redirect to a link it has just made for the storage that holds
 * the file. The hundreds of small reads of one clip would each wait for such a link, so the address the first read
 * ended at is used for the following ones, and asked for again only when it stops answering (such a link lasts
 * minutes). The reads stay out of the browser's cache: it lets one request at a time through for an address, and the
 * reads of a clip, all to one address, would go one after another.
 */
export const rangeReader = (file: string, signal: AbortSignal): ReadRange => {
  let direct: string | undefined;
  const ask = (url: string, offset: number, length: number): Promise<Response> =>
    fetch(url, { signal, cache: 'no-store', headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) } });
  return async (offset, length) => {
    let response = direct ? await ask(direct, offset, length).catch(() => undefined) : undefined;
    if (response?.status !== 206) {
      response = await ask(fileUrl(file), offset, length);
      direct = response.redirected && response.status === 206 ? response.url : undefined;
    }
    if (response.status !== 206) throw new Error('No ranges: ' + response.status);
    return new Uint8Array(await response.arrayBuffer());
  };
};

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
 * context: the player's AudioContext (made on first use). held: whether the player has a voice on this piece now.
 * changed: called when a piece has finished loading or failed, so the player looks again.
 */
export const createBuffers = (context: () => AudioContext, held: (key: string) => boolean, changed: () => void) => {
  const entries = new Map<string, Entry>();
  const pieces = new Map<string, Piece>();
  /** The decoded size of each piece that was loaded once, kept after it is dropped. */
  const sizes = new Map<string, number>();
  let clock = 0, running = 0, pumping = false;

  const kept = (e: Entry): number => (typeof e.state === 'object' ? bytesOf(e.state) : 0);
  const decodedBytes = (): number => [...entries.values()].reduce((sum, e) => sum + kept(e), 0);
  const forget = (key: string): void => { entries.delete(key); pieces.delete(key); };

  const trim = (): void => {
    const decoded = [...entries].filter(([, e]) => typeof e.state === 'object');
    let total = decoded.reduce((sum, [, e]) => sum + kept(e), 0);
    for (const [key, e] of decoded.sort((a, b) => a[1].used - b[1].used)) {
      if (total <= KEEP_BYTES) return;
      if (held(key)) continue;
      total -= kept(e); forget(key);
    }
  };

  /** The sound of the used seconds of a clip's file, or undefined where it has to be fetched whole. */
  const loadPart = async (piece: Piece): Promise<Decoded | undefined> => {
    if (!piece.part) return undefined;
    const stop = new AbortController();
    try {
      const sound = await mp4Sound(rangeReader(piece.file, stop.signal), piece.part.from, piece.part.to);
      if (!sound) return undefined;
      const buffer = await context().decodeAudioData(sound.adts.buffer as ArrayBuffer);
      return buffer.length > 0 ? { buffer, offset: sound.start, length: sound.length } : undefined;
    } catch {
      stop.abort();
      return undefined;
    }
  };

  const loadWhole = async (file: string): Promise<Decoded | undefined> => {
    const stop = new AbortController();
    const response = await fetch(fileUrl(file), { signal: stop.signal });
    const bytes = response.ok ? await capped(response, stop, FILE_BYTES) : undefined;
    const buffer = bytes ? await context().decodeAudioData(bytes) : undefined;
    return buffer && buffer.length > 0 ? { buffer, offset: 0, length: buffer.duration } : undefined;
  };

  /** Starts the waiting pieces, the nearest first: the ones needed now, then the later ones once those have arrived. */
  const pump = (): void => {
    for (;;) {
      const next = [...entries].filter(([, e]) => !e.started).sort((a, b) => a[1].near - b[1].near)[0];
      if (!next) return;
      const [key, entry] = next, piece = pieces.get(key);
      const urgent = [...entries.values()].some((e) => e.started && e.state === 'loading' && e.near === 0);
      if (!piece || running >= (entry.near === 0 ? LOADS_AT_ONCE : urgent ? 0 : AHEAD_AT_ONCE)) return;
      entry.started = true; running++;
      void loadPart(piece).then((part) => part ?? loadWhole(piece.file)).catch(() => undefined).then((decoded) => {
        running--;
        // Dropped while it loaded (the project changed): nothing to keep.
        if (entries.get(key) === entry) {
          entry.state = decoded ?? 'failed';
          if (decoded) sizes.set(key, bytesOf(decoded));
          trim(); changed();
        }
        pump();
      });
    }
  };

  const want = (piece: Piece, near = 0, ahead = false): void => {
    const known = entries.get(piece.key);
    if (known) { known.used = ++clock; known.near = near; return; }
    if (ahead && decodedBytes() + (sizes.get(piece.key) ?? 0) > KEEP_BYTES) return;
    pieces.set(piece.key, piece);
    entries.set(piece.key, { state: 'loading', used: ++clock, near, started: false });
    // After the caller's look is over: it asks for several pieces in one go, and the nearest of them all starts first.
    if (!pumping) { pumping = true; queueMicrotask(() => { pumping = false; pump(); }); }
  };

  return {
    want,
    stateOf: (key: string): BufferState | undefined => entries.get(key)?.state,
    /** Forgets the pieces that are not among these (a failed one is tried again if it comes back). */
    keepOnly: (keys: ReadonlySet<string>): void => { for (const key of [...entries.keys()]) if (!keys.has(key)) forget(key); },
    clear: (): void => { entries.clear(); pieces.clear(); },
  };
};
