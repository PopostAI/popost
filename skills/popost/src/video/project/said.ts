/**
 * What the speaking clips of a project say, for the lengths and the spans that follow speech (timeline/follow.ts): the
 * lines of each clip's speech receipt (<clip>.speech.json) with their times in seconds of the clip. The times are those
 * heard in this very clip, from popost video speech-check's measurement (its hash is the clip's) or from the clip's
 * speech observation, each line placed on the words matched to it; a line none of whose words was heard is null.
 * Without either, the slots the lines were asked for. A video material without a receipt with lines is left out.
 */
import type { Runtime } from '../../runtime';
import type { Project } from '../types';
import { isOutside } from './check';
import { keptMeasurement, lineTimes } from '../sound/speech-check';
import { observedWords } from '../replication/speech-observed';
import type { SaidClip, SaidLine, SaidTable } from '../timeline/follow';

interface ReceiptLine { text?: unknown; at?: unknown; to?: unknown; beat?: unknown }

const beatOf = (l: ReceiptLine): { beat?: number } => (typeof l.beat === 'number' && Number.isInteger(l.beat) ? { beat: l.beat } : {});
const textOf = (l: ReceiptLine): string => (typeof l.text === 'string' ? l.text : '');
const asked = (l: ReceiptLine): SaidLine | null => (typeof l.at === 'number' && typeof l.to === 'number' && l.to > l.at ? { at: l.at, to: l.to, ...beatOf(l), text: textOf(l) } : null);

/** What one clip says, or undefined when its receipt has no lines. root: the project directory; file: as video.json names it. */
export const saidByClip = async (rt: Runtime, root: string, file: string): Promise<SaidClip | undefined> => {
  const receipt = await rt.fs.readText(rt.path.resolve(root, file) + '.speech.json').then((t) => JSON.parse(t) as { lines?: unknown } | null, () => undefined);
  const lines: ReceiptLine[] = Array.isArray(receipt?.lines) ? receipt.lines.filter((l): l is ReceiptLine => !!l && typeof l === 'object') : [];
  if (!lines.length) return undefined;
  const measured = await keptMeasurement(rt, root, file).catch(() => undefined);
  const words = measured ? (measured.silent ? [] : measured.words) : await observedWords(rt, root, file).catch(() => undefined);
  const slots = lines.map(asked);
  if (!words) return { lines: slots, asked: slots, words: [], basis: 'asked' };
  const times = lineTimes(lines.map(textOf), words);
  return { lines: lines.map((l, i) => { const t = times[i]; return t ? { ...t, ...beatOf(l), text: textOf(l) } : null; }), asked: slots, words, basis: 'measured' };
};

/** What every video material of the project with a speech receipt says, by material id. root: the project directory. */
export const readSaid = async (rt: Runtime, root: string, project: Project): Promise<SaidTable> => {
  const clips = project.materials.filter((m) => m.kind === 'video' && m.file && !isOutside(m.file));
  const read = await Promise.all(clips.map(async (m) => [m.id, await saidByClip(rt, root, m.file ?? '')] as const));
  return Object.fromEntries(read.flatMap(([id, said]) => (said ? [[id, said] as const] : [])));
};
