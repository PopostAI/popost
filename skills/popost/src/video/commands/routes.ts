/**
 * `popost video routes`: how each mixed shot of a reference is made (template/routes.ts). show lists the shots that
 * put something photographed or rendered on a designed ground, with the method that suits each part and what a clip
 * costs; confirm records the user's answer. Local and free, but for the price quote, which is free too.
 */
import { printJson } from '../../core/util';
import { readRoutes, chosenRoutes, writeRoutes, ROUTES_FILE } from '../template/routes-record';
import { METHODS, openRoutes, type Method, type ShotRoute } from '../template/routes';
import { loadTemplate } from '../template/save';
import { command, userPath, VideoCommandError, type Commands } from './shared';

const PROJECT = { name: 'project', help: 'the video project directory' } as const;
const TEMPLATE = { flag: '--template', required: true, metavar: 'DIR', help: 'the template of the reference (template save)' } as const;

const questionOf = (r: ShotRoute): string =>
  'Shot ' + r.shot + ' (' + r.seconds + ' s): ' + r.live.map((l) => l.what).join('; ') + '. Recommended: a video model makes this part as a real-looking clip (paid by the second) and code draws the lettering and flat shapes over it. Alternative: all of it drawn in code, free, and it will look drawn, not filmed.';

const show = command(
  'lists the shots that show something photographed or rendered (a hand, a product that turns) on a designed ground, with the method that suits each part: the user chooses between a generated clip and a drawing in code, never the Agent. Free',
  { positionals: [PROJECT], options: [TEMPLATE] },
  async (args, rt) => {
    const { template: t } = await loadTemplate(rt, userPath(rt, args.req('template')));
    const routes = openRoutes(t), chosen = chosenRoutes(routes, await readRoutes(rt, userPath(rt, args.req('project'))));
    const open = routes.filter((r) => !chosen[String(r.shot)]);
    const unread = t.shots.some((s) => [...(s.elements?.design ?? []), ...(s.elements?.content ?? [])].some((l) => (l.kind === 'person' || l.kind === 'product' || l.kind === 'object' || l.kind === 'picture') && !l.matter));
    printJson(rt, {
      ok: true, shots: routes.map((r) => ({ ...r, ...(chosen[String(r.shot)] ? { chosen: chosen[String(r.shot)] } : {}), question: questionOf(r) })),
      ...(unread ? { note: 'Some layers of people, products, objects or pictures have no "matter" in elements.json, so a shot may be missing here: add it (video-elements.md, "What a layer is made of") and save the template again.' } : {}),
      next: !routes.length ? 'No shot needs the user\'s choice: draw the designed shots, make the filmed ones with clips.'
        : !open.length ? 'Every shot is decided.'
          : 'Ask the user in ONE message, with every question above and the price of the clips (popost video materials without --confirm), then record the answer: popost video routes confirm ' + args.req('project') + ' --template ' + args.req('template') + ' --quote "<their words>" [--shot N=scene|picture|clip].',
    });
  },
  (args) => args.string('project'),
);

const confirm = command(
  'records the user\'s choice for every mixed shot: the recommended method, but for the shots named with --shot. --unattended is for a run nobody attends, says who authorised it, and takes the recommended methods',
  {
    positionals: [PROJECT],
    options: [
      TEMPLATE,
      { flag: '--quote', metavar: 'WORDS', help: 'the user\'s own words' },
      { flag: '--unattended', metavar: 'WHO', help: 'instead of --quote: who authorised going on without asking, and in which words' },
      { flag: '--shot', kind: 'append', metavar: 'N=METHOD', help: 'the method the user chose for a shot when it is not the recommended one: ' + METHODS.join(', ') + '; repeat' },
    ],
  },
  async (args, rt) => {
    const quote = args.string('quote')?.trim(), unattended = args.string('unattended')?.trim();
    if (!quote === !unattended) throw new VideoCommandError('Give the user\'s own words with --quote, or --unattended "<who authorised it, and how>" for a run nobody attends; one of the two.');
    const { template: t } = await loadTemplate(rt, userPath(rt, args.req('template')));
    const routes = openRoutes(t);
    const methods: Record<string, Method> = {};
    for (const s of args.list('shot')) {
      const [, n, method] = /^(\d+)=([a-z]+)$/.exec(s) ?? [];
      if (!n || !METHODS.includes(method as Method)) throw new VideoCommandError('--shot is N=METHOD, the method one of ' + METHODS.join(', ') + '; it is ' + s + '.');
      if (!routes.some((r) => String(r.shot) === n)) throw new VideoCommandError('Shot ' + n + ' has no choice to record (popost video routes show lists those that have).');
      if (unattended && method !== 'clip') throw new VideoCommandError('An unattended run takes the recommended method: drawing shot ' + n + ' another way is the user\'s choice, recorded with --quote.');
      methods[n] = method as Method;
    }
    const dir = userPath(rt, args.req('project'));
    const record = await writeRoutes(rt, dir, routes, { by: quote ? 'user' : 'unattended', quote: (quote ?? unattended) as string, methods });
    printJson(rt, { ok: true, file: rt.path.join(dir, ROUTES_FILE), by: record.by, shots: Object.fromEntries(Object.entries(record.shots).map(([n, d]) => [n, d.method])),
      ...(Object.values(record.shots).some((d) => d.method === 'clip') ? { sound: 'The clips make the sound too: the reference\'s own soundtrack cannot go under them, so none of them is ordered "silent" for it. Record it now: popost video music plan --project ' + args.req('project') + ' --native-clips (video-motion.md, "A living thing on a designed page").' } : {}) });
  },
  (args) => args.string('project'),
);

export const routesCommands: Commands = { show, confirm };
