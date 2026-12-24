/**
 * The user's decision on how each mixed shot is made (routes.ts), kept in the project: production/routes.json. It
 * holds for the shots as they were shown: a template whose living things changed asks again for that shot only. An
 * unattended run records who authorised it and takes the recommended methods, never a cheaper one of its own choice.
 */
import { sha256, writeJson } from '../../core/util';
import type { Runtime } from '../../runtime';
import { InputsPending } from '../inputs/record';
import { METHODS, openRoutes, type Method, type ShotRoute } from './routes';
import type { Template } from './types';

export const ROUTES_FILE = 'production/routes.json';

export interface RouteDecision { method: Method; shown: string }
export interface RoutesRecord { version: 1; by: 'user' | 'unattended'; quote: string; at: string; shots: Record<string, RouteDecision> }

export const routeHash = (r: ShotRoute): string => sha256(JSON.stringify([r.shot, r.layout, r.live]));

export const readRoutes = async (rt: Runtime, dir: string): Promise<RoutesRecord | undefined> => {
  const data = await rt.fs.readText(rt.path.join(dir, ROUTES_FILE)).then((t) => JSON.parse(t) as Partial<RoutesRecord> | null, () => undefined);
  return data?.version === 1 && typeof data.shots === 'object' && data.shots !== null ? (data as RoutesRecord) : undefined;
};

/** The chosen method of each open shot that was decided as it stands. */
export const chosenRoutes = (routes: readonly ShotRoute[], record: RoutesRecord | undefined): Record<string, Method> =>
  Object.fromEntries(routes.flatMap((r) => {
    const d = record?.shots[String(r.shot)];
    return d && d.shown === routeHash(r) && METHODS.includes(d.method) ? [[String(r.shot), d.method]] : [];
  }));

export const writeRoutes = async (rt: Runtime, dir: string, routes: readonly ShotRoute[], o: { by: RoutesRecord['by']; quote: string; methods: Readonly<Record<string, Method>> }): Promise<RoutesRecord> => {
  const record: RoutesRecord = {
    version: 1, by: o.by, quote: o.quote, at: rt.now().toISOString(),
    shots: Object.fromEntries(routes.map((r) => [String(r.shot), { method: o.methods[String(r.shot)] ?? r.recommended, shown: routeHash(r) }])),
  };
  await rt.fs.mkdir(rt.path.join(dir, 'production'));
  await writeJson(rt, rt.path.join(dir, ROUTES_FILE), record);
  return record;
};

/** Stops a fill (exit code 3) while a mixed shot has no decision; else the chosen methods. project, template: as typed. */
export const holdRoutes = async (rt: Runtime, dir: string, t: Template, typed: { project: string; template: string }): Promise<{ routes: ShotRoute[]; chosen: Record<string, Method> }> => {
  const routes = openRoutes(t);
  const chosen = routes.length ? chosenRoutes(routes, await readRoutes(rt, dir)) : {};
  const open = routes.filter((r) => !chosen[String(r.shot)]);
  if (!open.length) return { routes, chosen };
  throw new InputsPending({
    confirm: { reason: 'routes', shots: open.map((r) => ({ shot: r.shot, seconds: r.seconds, live: r.live.map((l) => l.what), recommended: r.recommended })) },
    next: 'Nothing was written: shot' + (open.length === 1 ? ' ' : 's ') + open.map((r) => r.shot).join(', ') + ' of the reference show' + (open.length === 1 ? 's' : '') + ' something photographed or rendered on a designed ground, and whether it is drawn in code or made by a video model is the user\'s choice. '
      + 'Run popost video routes show ' + typed.project + ' --template ' + typed.template + ', put its question to the user in one message, and record their answer with popost video routes confirm.',
  });
};
