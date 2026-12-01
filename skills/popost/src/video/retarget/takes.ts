/**
 * The voice-over in takes, the way a narrator reads a script: the consecutive lines of the narration are spoken in one
 * call (a take, up to TAKE_MAX characters), the speaker's word times say where each line begins in it, and the picture
 * follows the voice: a caption beat lasts from its line's first word to the next line's, and the shots move with the
 * beats (retarget's re-flow, spoken.next). One call costs less than one a line and keeps the reading's own rhythm and
 * intonation. A take is cut only between two lines, in the pause the speaker left there: where the reference holds the
 * picture for more than a second between them (a shot without words), or where --keep-length keeps a beat longer than
 * the voice needs. A beat the voice does not say (a person of a clip says it) ends a take. speak.ts lays the takes.
 */
import { alignScript, tokenize } from '../align/index';
import type { SpokenWord } from '../speech/types';
import type { SpokenTime } from '../voice/index';

/** The most characters a take holds; a longer narration is spoken in several, cut between lines. */
export const TAKE_MAX = 1000;
/**
 * The most a narration in takes is sped up as a whole, by default, to keep the reference's length (pitch kept): the
 * way a narrator reads a little faster to fit the cut. --fit-tempo may allow more (at most 1.5); --fit-tempo 1: never.
 */
export const LENGTH_TEMPO = 1.25;

/** The cap of the length fit: max(--fit-tempo, LENGTH_TEMPO), or 1 when --fit-tempo 1 forbids any change of tempo. */
export const lengthCap = (fitTempo?: number): number => (fitTempo === 1 ? 1 : Math.max(fitTempo ?? 1, LENGTH_TEMPO));

/**
 * The one tempo that brings the narrated video within `target` frames: 1 when it fits as spoken, the least that fits
 * up to `max`, else `max`. total(t): the video's frames with every take sped up t times (shorter as t grows).
 */
export const lengthTempo = (total: (t: number) => number, target: number, max: number): number => {
  if (max <= 1 || total(1) <= target) return 1;
  if (total(max) > target) return max;
  let lo = 1, hi = max;
  for (let k = 0; k < 14; k++) {
    const mid = (lo + hi) / 2;
    if (total(mid) <= target) hi = mid;
    else lo = mid;
  }
  return Math.ceil(hi * 1000) / 1000;
};

/** A pause of the reference between two lines longer than this (seconds) is kept: the take is cut there. */
export const HELD_GAP_SECONDS = 1;

export interface Take { lines: number[]; text: string }
/** Where a line is spoken in its take: seconds from the take's first sound. */
export interface Span { start: number; end: number }

const ENDS = /[。！？!?…；;，,、：:.]$/u;
const WIDE = /[\u{3000}-\u{30ff}\u{3400}-\u{9fff}\u{ac00}-\u{d7af}\u{ff00}-\u{ffef}]$/u;

/** The text of a take: its lines in order; a line without punctuation of its own at its end gets a light pause after it. */
export const takeText = (lines: readonly string[]): string =>
  lines.reduce((text, raw, j) => {
    const line = raw.trim();
    const said = j === lines.length - 1 || ENDS.test(line) ? line : line + (WIDE.test(line) ? '，' : ',');
    return text + (text && !WIDE.test(text) ? ' ' : '') + said;
  }, '');

/** The takes of the lines the voice says, by beat ('' : the voice says nothing there). */
export const takesOf = (lines: readonly string[]): Take[] => {
  const takes: Take[] = [];
  let run: number[] = [];
  const close = (): void => {
    if (run.length) takes.push({ lines: run, text: takeText(run.map((k) => lines[k] ?? '')) });
    run = [];
  };
  lines.forEach((line, i) => {
    if (!line.trim()) return close();
    if (run.length && takeText([...run, i].map((k) => lines[k] ?? '')).length > TAKE_MAX) close();
    run.push(i);
  });
  close();
  return takes;
};

/**
 * Where each line of a take is spoken in it, from the words the speaker timed (seconds from its first sound). The
 * lines' words are matched to what was said (align/index.ts); a word that was said otherwise takes the time of what
 * was said in its place, one nobody said shares the time around it. matched: the share of words said as written.
 */
export const lineSpans = (lines: readonly string[], words: readonly SpokenTime[]): { spans: Span[]; matched: number } => {
  const heard: SpokenWord[] = words.map((w) => ({ text: w.text, start: Math.round(w.start * 1000), end: Math.round(w.end * 1000), confidence: 1 }));
  const a = alignScript(lines.join(' '), heard);
  let k = 0, last = 0;
  const spans = lines.map((line) => {
    const part = a.tokens.slice(k, k + tokenize(line).length);
    k += part.length;
    const first = part[0], end = part[part.length - 1];
    const span = first && end ? { start: first.start / 1000, end: end.end / 1000 } : { start: last, end: last };
    last = span.end;
    return span;
  });
  return { spans, matched: a.matchedShare };
};

/** Words of the lines spread evenly over a take of `seconds`: when nothing timed or heard them. */
export const spreadWords = (lines: readonly string[], seconds: number): SpokenTime[] => {
  const units = lines.flatMap((l) => tokenize(l));
  const each = seconds / Math.max(1, units.length);
  return units.map((text, k) => ({ text, start: k * each, end: (k + 1) * each }));
};

/** The reference's beats on the project's clock: where beat i starts and how long it is. */
export interface BeatClock { starts: readonly number[]; slots: readonly number[] }

/** A stretch of a take laid where its first line's beat begins: its lines, and the seconds of the take it holds. */
export interface TakePiece { lines: number[]; from: number; to?: number; why?: string }

/**
 * A take stays whole unless keepPauses preserves a reference hold longer than HELD_GAP_SECONDS, or hold keeps a
 * beat longer than the voice needs. Then cut in the middle of the pause between the two lines.
 */
export const piecesOf = (take: Take, spans: readonly Span[], ref: BeatClock, fps: number, hold: boolean, keepPauses = false): TakePiece[] => {
  const pieces: TakePiece[] = [];
  let lines = [take.lines[0] as number], from = 0;
  for (let j = 1; j < take.lines.length; j++) {
    const a = take.lines[j - 1] as number, b = take.lines[j] as number;
    const sa = spans[j - 1] as Span, sb = spans[j] as Span;
    const gap = (ref.starts[b] ?? 0) - ((ref.starts[a] ?? 0) + (ref.slots[a] ?? 0));
    const held = (ref.starts[b] ?? 0) - (ref.starts[a] ?? 0) > (sb.start - sa.start) * fps;
    const why = (keepPauses || hold) && gap > HELD_GAP_SECONDS * fps ? 'the reference holds the picture ' + (gap / fps).toFixed(1) + ' s before the next line' : hold && held ? 'the beat keeps its reference length (--keep-length)' : undefined;
    if (!why) { lines.push(b); continue; }
    const cut = Math.round(((sa.end + sb.start) / 2) * 1000) / 1000;
    pieces.push({ lines, from, to: cut, why });
    lines = [b];
    from = cut;
  }
  return [...pieces, { lines, from }];
};

/**
 * What the re-flow needs from the pieces: frames[i], how long line i is spoken; next[i], how many frames after line
 * i starts the next line of its piece starts (from the piece's first line, so that rounding does not add up).
 */
export const flowOf = (pieces: readonly TakePiece[], spanOf: (i: number) => Span, fps: number, count: number): { frames: number[]; next: (number | undefined)[] } => {
  const frames = Array.from({ length: count }, () => 0);
  const next: (number | undefined)[] = Array.from({ length: count }, () => undefined);
  for (const piece of pieces) {
    const s0 = spanOf(piece.lines[0] as number).start;
    const at = (i: number): number => Math.round((spanOf(i).start - s0) * fps);
    piece.lines.forEach((i, q) => {
      const s = spanOf(i), after = piece.lines[q + 1];
      frames[i] = Math.max(1, Math.round((s.end - s.start) * fps));
      if (after !== undefined) next[i] = Math.max(1, at(after) - at(i));
    });
  }
  return { frames, next };
};
