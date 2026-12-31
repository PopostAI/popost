import type { DocIndex, ElementInfo, NodeId, Relocation, Splice } from '../contracts';
import { isInReplaced, mapOffset } from './splices';

export type { Relocation };
export { mapOffset };

export interface IdSource {
  newId(): NodeId;
}

/** Monotonic `n<counter>` id generator; one per editing session. */
export function createIdSource(start = 1): IdSource {
  let counter = start;
  return { newId: () => `n${counter++}` };
}

/** Default source used by `parseIndex` when the caller does not supply one. */
export const sessionIds: IdSource = createIdSource();

/** Reverse relocations for an inverse edit (`to` -> `from`). */
export function invertRelocations(moved?: readonly Relocation[]): Relocation[] | undefined {
  if (!moved?.length) return undefined;
  return moved.map(({ from, to, length }) => ({ from: to, to: from, length }));
}

function rangeUntouched(splices: readonly Splice[], start: number, end: number): boolean {
  return !splices.some((s) => (s.end > s.start ? s.start < end && s.end > start : s.start > start && s.start < end));
}

/**
 * Compose relocations across two consecutive edits `A -> B` (`first`, with `inverse1`) and
 * `B -> C` (`second`, with `splices2`). Only ranges that move rigidly without internal splices are kept.
 */
export function composeRelocations(
  first: readonly Relocation[] | undefined,
  second: readonly Relocation[] | undefined,
  splices2: readonly Splice[],
  inverse1: readonly Splice[],
): Relocation[] | undefined {
  if (!first?.length && !second?.length) return undefined;
  const out: Relocation[] = [];
  for (const r1 of first ?? []) {
    const end1 = r1.to + r1.length;
    const carrier = second?.find((r2) => r2.from <= r1.to && end1 <= r2.from + r2.length);
    if (carrier) {
      out.push({ from: r1.from, to: carrier.to + (r1.to - carrier.from), length: r1.length });
    } else if (rangeUntouched(splices2, r1.to, end1)) {
      out.push({ from: r1.from, to: mapOffset(splices2, r1.to, 1), length: r1.length });
    }
  }
  for (const r2 of second ?? []) {
    const end2 = r2.from + r2.length;
    if (first?.some((r1) => r1.to < end2 && r1.to + r1.length > r2.from)) continue;
    if (rangeUntouched(inverse1, r2.from, end2)) {
      out.push({ from: mapOffset(inverse1, r2.from, 1), to: r2.to, length: r2.length });
    }
  }
  return out.length ? out : undefined;
}

export interface PrevState {
  index: DocIndex;
  splices: readonly Splice[];
  moved?: readonly Relocation[];
}

/** Implied `<html>/<head>/<body>` have no start tag of their own. */
export function isImplied(el: ElementInfo): boolean {
  return el.startTagEnd === el.start;
}

/** Where an old element's start offset lands in the new source, or null if it was replaced. */
export function mapStart(prev: Pick<PrevState, 'splices' | 'moved'>, pos: number): number | null {
  for (const r of prev.moved ?? []) {
    if (pos >= r.from && pos < r.from + r.length) return r.to + (pos - r.from);
  }
  if (isInReplaced(prev.splices, pos)) return null;
  return mapOffset(prev.splices, pos, 1);
}

/** Pair old elements with elements of the new (raw) index; maps old id to new raw id. */
export function matchElements(raw: DocIndex, prev: PrevState): Map<NodeId, NodeId> {
  const byStart = new Map<number, ElementInfo>();
  for (const el of raw.elements.values()) if (!isImplied(el)) byStart.set(el.start, el);

  const pairs = new Map<NodeId, NodeId>();
  const taken = new Set<NodeId>();
  const link = (old: NodeId, next: NodeId | null): void => {
    if (next !== null && !taken.has(next)) {
      pairs.set(old, next);
      taken.add(next);
    }
  };

  for (const oldEl of prev.index.elements.values()) {
    if (isImplied(oldEl)) continue;
    const pos = mapStart(prev, oldEl.start);
    const next = pos === null ? undefined : byStart.get(pos);
    if (next && next.tag === oldEl.tag) link(oldEl.id, next.id);
  }
  // The three structural elements always keep their identity.
  const roles = ['html', 'head', 'body'] as const;
  for (const role of roles) {
    const oldId = prev.index[role];
    const newId = raw[role];
    if (oldId !== null && newId !== null) link(oldId, newId);
  }
  return pairs;
}

/**
 * Replace the provisional ids of a freshly parsed index with stable ones: elements matched
 * through the splices keep their old id, everything else gets a fresh one (document order).
 */
export function assignIds(raw: DocIndex, prev?: PrevState, ids: IdSource = sessionIds): DocIndex {
  const matched = prev ? matchElements(raw, prev) : new Map<NodeId, NodeId>();
  const rawToFinal = new Map<NodeId, NodeId>();
  for (const [oldId, rawId] of matched) rawToFinal.set(rawId, oldId);
  for (const rawId of raw.order) {
    if (!rawToFinal.has(rawId)) rawToFinal.set(rawId, ids.newId());
  }

  const final = (id: NodeId): NodeId => rawToFinal.get(id) as NodeId;
  const elements = new Map<NodeId, ElementInfo>();
  for (const rawId of raw.order) {
    const el = raw.elements.get(rawId) as ElementInfo;
    elements.set(final(rawId), {
      ...el,
      id: final(rawId),
      parent: el.parent === null ? null : final(el.parent),
      children: el.children.map(final),
    });
  }
  if (elements.size !== raw.order.length) throw new Error('assignIds: id collision (id source out of sync)');

  const opt = (id: NodeId | null): NodeId | null => (id === null ? null : final(id));
  return {
    source: raw.source,
    elements,
    order: raw.order.map(final),
    html: opt(raw.html),
    head: opt(raw.head),
    body: opt(raw.body),
  };
}
