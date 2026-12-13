/**
 * What the words of a request say about how the shot should be built, as warnings: nothing here refuses a list.
 *
 * Graphics inside a clip. A window, a caption, a mark or a logo asked for inside generated footage is baked into its
 * pixels: it cannot be moved, timed or corrected, and a clip that is shown in a window then has a window in a window.
 * Footage is asked for as a clean full frame; the window, the captions and the marks are the project's.
 *
 * Words are matched in English and Chinese, the languages prompts are written in here; a clause that says something
 * is absent ("no captions", "不要字幕") is not counted. Pure.
 */
import { warning } from '../project/check-common';
import type { Problem } from '../types';

/** Clauses that say something is not there: from the word to the end of its clause. */
const ABSENT = /\b(no|without|never|not|don't|do not|free of)\b[^.;:。；：]*|(不要|没有|不含|不出现|不带|别加|无)[^。；.;，,：:]*/gi;
const DRAWN_IN = /\bpicture[- ]in[- ]picture\b|\bpip\b|\binset (window|frame|video|picture)\b|\bsplit[- ]screen\b|\b(small|round|circular) (window|bubble|avatar|inset)\b|\bsubtitles?\b|\bcaptions?\b|\bwatermarks?\b|\blower[- ]third\b|\blogo overlay\b|\bon[- ]screen (text|graphics?|titles?)\b|画中画|小窗|分屏|字幕|水印|花字|贴纸|角标/i;

/** The first thing a prompt asks to have drawn into the picture, or undefined. */
export const drawnInAsked = (prompt: string): string | undefined => DRAWN_IN.exec(prompt.replace(ABSENT, ' '))?.[0];

const CLEAN_FIX =
  'Ask for a clean full frame: what the camera sees and nothing drawn on it. The window is a video item\'s box or an overlay\'s opening, the captions a text track, the marks and logos pictures or a scene of the project (video-performers.md, "A clean clip").';

interface Asked { file?: unknown; prompt?: unknown }

/** The warnings the prompts of a list of requests earn. */
export const promptAdvice = (requests: unknown): Problem[] => {
  if (!Array.isArray(requests)) return [];
  return requests.flatMap((r: Asked | null, i): Problem[] => {
    if (!r || typeof r !== 'object' || typeof r.prompt !== 'string' || typeof r.file !== 'string' || !/\.(mp4|mov|webm)$/i.test(r.file)) return [];
    const drawn = drawnInAsked(r.prompt);
    return drawn ? [warning('[' + i + '].prompt', 'The prompt of ' + r.file + ' asks for "' + drawn + '" inside the clip. What a model draws into footage is baked into its pixels: it cannot be moved, timed or corrected, and it is there again in every window the clip is shown in.', CLEAN_FIX)] : [];
  });
};
