/**
 * `popost video motion-guide`: a span of a reference video redrawn without who is in it (media/motion-guide.ts), to
 * name in "videos" of a clip request whose person is new. Local work: nothing is sent and nothing is priced.
 */
import { printJson } from '../../core/util';
import { parseHex } from '../media/flat-ground';
import { makeMotionGuide } from '../media/motion-guide';
import { command, userPath, VideoCommandError, type Commands } from './shared';

const motionGuide = command(
  'redraws a span of the reference (2 to 15 s) as flat grey shapes without faces, prints or sound, so that a clip with a new person can follow its movements: name the file in "videos" of the request. Local and free',
  {
    positionals: [{ name: 'video', help: 'the reference video' }],
    options: [
      { flag: '--out', required: true, metavar: 'FILE', help: 'the guide to write, in the project (assets/dance.guide.mp4)' },
      { flag: '--from', kind: 'number', metavar: 'S', help: 'where the span starts, in seconds (default 0)' },
      { flag: '--to', kind: 'number', metavar: 'S', help: 'where it ends (default: the end of the video)' },
      { flag: '--page', metavar: 'HEX', help: 'for a designed shot: draw only what has a colour of its own (a hand, a plant), on this page colour, without its lettering, shapes and ground' },
    ],
  },
  async (args, rt) => {
    const out = userPath(rt, args.req('out')), from = args.number('from'), to = args.number('to');
    if (!/\.mp4$/i.test(out)) throw new VideoCommandError('--out is an .mp4 file; it is ' + out + '.');
    const typed = args.string('page'), page = typed === undefined ? undefined : parseHex(typed);
    if (typed !== undefined && !page) throw new VideoCommandError('--page is a colour of six hex digits, for example "#f2ede9"; it is ' + typed + '.');
    const guide = await makeMotionGuide(rt, { ...(page ? { page } : {}), video: userPath(rt, args.req('video')), out, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) })
      .catch((e: unknown) => { throw e instanceof RangeError ? new VideoCommandError(e.message) : e; });
    printJson(rt, { ok: true, file: out, seconds: [guide.from, guide.to], size: [guide.width, guide.height],
      next: 'Look at some frames of it: no face, print or lettering may be readable, and the movements must be. Then name it in "videos" of the clip\'s request, beside the cast; the program tells the model what to take from it.' });
  },
);

export const motionGuideCommands: Commands = { 'motion-guide': motionGuide };
