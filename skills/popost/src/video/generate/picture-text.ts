/**
 * Words laid over a picture that is handed to a video model. A frame taken from a finished video brings its captions
 * along, and the model re-draws what it is shown: the clip comes back with captions nobody wrote, baked into its
 * pixels. With a text reader the pictures of the clips still to be made are read, and one with a caption-like line is
 * named with its words. Without one nothing is claimed: the pictures nobody read are named, to be opened. Warnings
 * only: a sign or a label that belongs to the place is no mistake, and only whoever looks can tell.
 */
import type { Runtime } from '../../runtime';
import { warning } from '../project/check-common';
import { commandTextReader } from '../text/reader-command';
import type { TextLine } from '../text/types';
import type { Problem } from '../types';
import { readMaterialReceipt } from './provenance';

/** A caption or a title: read with some certainty, two characters or more, this high, this wide and this near the middle (fractions of the picture). */
const LINE = { confidence: 0.6, height: 0.02, width: 0.12, offCentre: 0.2 } as const;
/** Pictures named in one message. */
const NAMED = 6;

const FIX = 'Open the picture. When the words were laid over it (a caption, a title, a watermark), take a frame without them, or crop to the person or thing above or below them; never send it as it is and ask the model to leave the words out. When they belong to what is shown (a shop sign, a label), leave it (video-performers.md, "A clean clip").';

export const captionLike = (l: TextLine): boolean =>
  l.confidence >= LINE.confidence && [...l.text.replace(/\s+/g, '')].length >= 2 && l.box[3] >= LINE.height && l.box[2] >= LINE.width && Math.abs(l.box[0] + l.box[2] / 2 - 0.5) <= LINE.offCentre;

export interface PictureWords { file: string; words: string[] }

/** The caption-like words of each picture (absolute paths); undefined when nothing here reads text, or the reader failed. */
export const wordsOnPictures = async (rt: Runtime, files: readonly string[]): Promise<PictureWords[] | undefined> => {
  const reader = commandTextReader(rt);
  if (!reader) return undefined;
  const samples = await reader.read(files.map((file, frame) => ({ frame, file }))).catch(() => undefined);
  return samples?.flatMap((s) => {
    const words = s.lines.filter(captionLike).map((l) => l.text.trim()), file = files[s.frame];
    return words.length && file !== undefined ? [{ file, words }] : [];
  });
};

const named = (files: readonly string[]): string => files.slice(0, NAMED).join(', ') + (files.length > NAMED ? ' and ' + (files.length - NAMED) + ' more' : '');

/** What is said of the pictures of clips not made yet. shown: how the message names a file; absolute paths go in. */
export const pictureTextProblems = async (rt: Runtime, files: readonly string[], shown: (file: string) => string): Promise<Problem[]> => {
  if (!files.length) return [];
  const found = await wordsOnPictures(rt, files);
  if (!found) return [warning('images', 'Nothing here reads text, so nobody has checked these reference pictures for words laid over them: ' + named(files.map(shown)) + '. A video model re-draws a caption it is shown, and the clip then has captions nobody wrote.', FIX)];
  return found.map((p) => warning(shown(p.file), 'This reference picture has words on it: ' + p.words.slice(0, 3).map((w) => JSON.stringify(w)).join(', ') + '. A video model re-draws a caption it is shown, and the clip then has captions nobody wrote.', FIX));
};

interface Asked { file?: unknown; images?: unknown; firstFrame?: unknown; lastFrame?: unknown }

/** The pictures the clips of a list are sent with, each once: clips that exist are left out, and so are pictures made here from a prompt and the product's. */
const picturesOf = async (rt: Runtime, requests: readonly (Asked | null)[], dir: string, products: ReadonlySet<string>): Promise<string[]> => {
  const files = new Set<string>();
  for (const r of requests) {
    if (typeof r?.file !== 'string' || !/\.(mp4|mov|webm)$/i.test(r.file) || (await rt.fs.stat(rt.path.resolve(dir, r.file)))) continue;
    for (const p of [...(Array.isArray(r.images) ? r.images : []), r.firstFrame, r.lastFrame]) if (typeof p === 'string' && !products.has(p)) files.add(p);
  }
  const out: string[] = [];
  for (const p of files) {
    const full = rt.path.resolve(dir, p);
    if ((await rt.fs.stat(full))?.isFile && !(await readMaterialReceipt(rt, full))) out.push(full);
  }
  return out;
};

/** The warnings a list of requests earns for the words on its pictures. products: the pictures of the product sheet. */
export const pictureTextAdvice = async (rt: Runtime, requests: unknown, dir: string, products: readonly string[] = []): Promise<Problem[]> =>
  Array.isArray(requests) ? pictureTextProblems(rt, await picturesOf(rt, requests as (Asked | null)[], dir, new Set(products)), (file) => rt.path.relative(dir, file).split(rt.path.sep).join('/')) : [];
