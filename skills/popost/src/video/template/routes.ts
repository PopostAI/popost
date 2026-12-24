/**
 * How each thing of a mixed shot is made. On a designed ground (flat colour, lettering, drawn shapes) a reference may
 * also show something photographed or rendered: a hand, a key ring, a product that turns. Code draws the first kind
 * exactly and the second kind badly, a video model the other way round, and which of the two a re-make may be is a
 * question of money and of look: the user's to answer, not the Agent's. So the reading says of each layer what it is
 * made of ("matter"), each kind has the method that suits it, and a shot that mixes a designed ground with a living
 * thing waits for the user's word (routes-record.ts) before a fill may draw that thing in code.
 *
 * Filmed footage and flat motion graphics have one sensible method, so nothing is asked of them. Pure.
 */
import { warning } from '../project/check-common';
import type { Problem } from '../types';
import type { Matter } from '../elements/types';
import type { Template, TemplateLayer } from './types';

/** scene: drawn in code. picture: a still picture moved as a layer. clip: a generated clip under the drawn layers. */
export const METHODS = ['scene', 'picture', 'clip'] as const;
export type Method = (typeof METHODS)[number];
export const METHOD_OF: Readonly<Record<Matter, Method>> = { flat: 'scene', still: 'picture', live: 'clip' };

export interface ShotRoute {
  /** From 1. */
  shot: number;
  seconds: number;
  layout: string;
  /** The living things in it, as the reading names them. */
  live: { id: string; what: string }[];
  /** The method each layer's matter suits, flat layers left out. */
  layers: { id: string; matter: Matter; method: Method }[];
  recommended: Method;
}

const shown = (l: TemplateLayer): string => (l.content ?? l.look).replace(/\s+/g, ' ').trim().slice(0, 120);

/** The shots of a template whose method is the user's to choose: a living thing on a designed ground. */
export const openRoutes = (t: Template): ShotRoute[] =>
  t.shots.flatMap((s, k): ShotRoute[] => {
    const e = s.elements;
    if (!e || e.frame === 'full') return [];
    const layers = [...e.design, ...e.content];
    const live = layers.filter((l) => l.matter === 'live');
    // Without a ground or a frame that is drawn, the shot is footage: a clip is the only method.
    if (!live.length || !layers.some((l) => (l.kind === 'ground' || l.kind === 'frame') && l.matter !== 'live')) return [];
    return [{
      shot: k + 1, seconds: Number((s.frames / t.canvas.fps).toFixed(2)), layout: e.layout, live: live.map((l) => ({ id: l.id, what: shown(l) })),
      layers: layers.flatMap((l) => (l.matter && l.matter !== 'flat' ? [{ id: l.id, matter: l.matter, method: METHOD_OF[l.matter] }] : [])),
      recommended: 'clip',
    }];
  });

/** What a filled shot shows of a method: a clip or a picture as its base or among its items. */
const shows = (shot: unknown, method: Method): boolean => {
  const s = (typeof shot === 'object' && shot !== null ? shot : {}) as { footage?: unknown; picture?: unknown; items?: unknown };
  const items = (Array.isArray(s.items) ? s.items : []) as { video?: unknown; image?: unknown }[];
  if (method === 'clip') return typeof s.footage === 'string' || items.some((i) => typeof i?.video === 'string');
  return method === 'scene' || shows(shot, 'clip') || typeof s.picture === 'string' || items.some((i) => typeof i?.image === 'string');
};

/** The shots a fill makes with less than the chosen method: the user chose a clip and the fill draws it. */
export const routeFillProblems = (routes: readonly ShotRoute[], chosen: Readonly<Record<string, Method>>, shots: unknown): Problem[] =>
  routes.flatMap((r) => {
    const method = chosen[String(r.shot)];
    const shot: unknown = Array.isArray(shots) ? shots[r.shot - 1] : undefined;
    if (!method || shot === undefined || shows(shot, method)) return [];
    return [{
      ...warning('shots[' + (r.shot - 1) + ']', 'Shot ' + r.shot + ' was agreed to show ' + r.live.map((l) => l.what).join(', ') + ' as ' + (method === 'clip' ? 'a generated clip' : 'a picture') + ', and the fill draws it in code.',
        method === 'clip'
          ? 'Make the clip (popost video materials) and fill the shot with it: "footage" with the lettering and shapes as its "overlay", or a scene with the clip among its "items". To draw it in code instead, ask the user and record their words: popost video routes confirm.'
          : 'Fill the shot with the picture ("picture" with an "overlay", or among its "items"), or ask the user and record their words: popost video routes confirm.'),
      level: 'error' as const,
    }];
  });
