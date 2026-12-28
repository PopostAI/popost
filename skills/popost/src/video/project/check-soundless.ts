/**
 * A finished video that plays no sound at all, although the reference it was made from has one. Every other sound
 * check looks at a sound that is there (its level, its end, what overlaps it), so a film whose clips were all made
 * silent and that has no track passed every one of them. It is an error before a render and a warning while the
 * project is still being built, where the sound is often the last thing to go in. A video that is silent on purpose
 * says so in its music plan (silentEnd), with the user's words or the reading's.
 */
import { readMusicPlan } from '../music/provenance';
import type { Runtime } from '../../runtime';
import type { Problem, Resolved } from '../types';
import { error, warning } from './check-common';

/** The measurement of the reference that template fill and retarget keep in the project. */
const REFERENCE_MEASURE = 'reference.measure.json';

/** Whether the project was made from a reference that has a sound track. */
const referenceSounds = async (rt: Runtime, dir: string): Promise<boolean> =>
  rt.fs.readText(rt.path.join(dir, REFERENCE_MEASURE)).then((t) => (JSON.parse(t) as { source?: { hasAudio?: unknown } } | null)?.source?.hasAudio === true, () => false);

/** The footage the timeline shows, by its files, for the message. */
const footageOf = (r: Pick<Resolved, 'footage'>): string[] => [...new Set(Object.values(r.footage ?? {}).map((f) => f.src))].sort();

/** dir: the project directory; shown: as the user typed it, for the commands. final: the project is about to be rendered. */
export const soundlessFilmProblems = async (rt: Runtime, dir: string, r: Pick<Resolved, 'audio' | 'footage'>, o: { shown: string; final: boolean }): Promise<Problem[]> => {
  if (r.audio.length || !(await referenceSounds(rt, dir)) || (await readMusicPlan(rt, dir))?.silentEnd) return [];
  const files = footageOf(r);
  const clips = files.length ? ' None of its clips is heard (' + files.slice(0, 6).join(', ') + (files.length > 6 ? ' and ' + (files.length - 6) + ' more' : '') + '): each was made without a sound, or is muted in the fill.' : '';
  return [(o.final ? error : warning)('(root)', 'The video plays no sound at all, and its reference has one.' + clips,
    'Give it the sound the reference has: people who speak are heard from their own clips (order those clips with "speech", never "sound": "silent"), a narrator is the fill\'s "voice", and the reference\'s own music goes in with popost video replication sound when nobody speaks over it. A clip that is muted in the fill is heard again without its "audio": false. '
    + 'Only when the user asked for a video without sound, record their words: popost video music plan --project ' + o.shown + ' --silent-end "<their words>".')];
};
