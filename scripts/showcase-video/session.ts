import { DomUtils, parseDocument } from 'htmlparser2';
import { parseProject } from '../../skills/popost/src/video/project/schema';
import { checkProject } from '../../skills/popost/src/video/project/check';
import { resolve } from '../../skills/popost/src/video/timeline/resolve';
import { applyOp, opLabel, readOp } from '../../skills/popost/src/video/preview/edit/ops';
import { retimeSource } from '../../skills/popost/src/video/preview/edit/retime';
import type { PreviewState, StepKind } from '../../skills/popost/src/video/preview/protocol';
import type { SceneSlot } from '../../skills/popost/src/video/preview/studio-data';
import type { FootageInfo, Problem, WordsInfo } from '../../skills/popost/src/video/types';

export interface Sample {
  titles: { en: string; zh: string };
  source: unknown;
  assets: string[];
  scenes: Record<string, string>;
  footage: Record<string, FootageInfo>;
  words: Record<string, WordsInfo>;
  audioFiles: Record<string, string>;
  thumbnailCount: number;
}

interface Step { before: unknown; after: unknown; op: StepKind; label: string }
type Checked = Pick<PreviewState, 'problems' | 'resolved'>;

export function createSession(sample: Sample, lang: 'zh' | 'en', saved: unknown, persist: (source: unknown) => void) {
  const files = { dir: sample.titles[lang], present: new Set(sample.assets), scenes: sample.scenes };
  function validate(value: unknown): Checked {
    const parsed = parseProject(value);
    const problems = [
      ...parsed.problems,
      ...(parsed.project ? checkProject(parsed.project, { files, footage: sample.footage, words: sample.words }) : []),
    ];
    const resolved = parsed.project && !problems.some((problem) => problem.level === 'error')
      ? resolve(parsed.project, sample.footage, sample.words) : null;
    return { problems, resolved };
  }

  const restored = saved === undefined ? undefined : validate(saved);
  let source = restored?.resolved ? saved : sample.source;
  let checked = restored?.resolved ? restored : validate(source);
  let generation = 0;
  let undo: Step[] = [];
  let redo: Step[] = [];
  const history = () => ({ undo: undo.length, redo: redo.length, backup: undo.length > 0 });
  const state = (): PreviewState => ({
    ...checked, generation, source,
    project: { dir: location.pathname, name: sample.titles[lang] },
    reference: null, measure: null, referenceMeasure: null, score: null, notes: null, messages: [],
    edit: { ...history(), render: { state: 'idle' } },
  });
  const refused = (problems: Problem[]) => ({ ok: false as const, problems, history: history() });
  function accept(step: Step, next: Checked, op: StepKind | 'undo' | 'redo') {
    source = op === 'undo' ? step.before : step.after;
    checked = next;
    generation++;
    persist(source);
    return { ok: true as const, op, step: step.op, label: step.label, history: history(), state: state() };
  }
  function commit(next: unknown, op: StepKind, label: string) {
    const validated = validate(next);
    if (!validated.resolved) return refused(validated.problems);
    const step = { before: source, after: next, op, label };
    undo = [...undo, step].slice(-100);
    redo = [];
    return accept(step, validated, op);
  }
  function apply(input: unknown) {
    const read = readOp(input);
    if ('problem' in read) return refused([read.problem]);
    const applied = applyOp(source, read.op);
    if ('problem' in applied) return refused([applied.problem]);
    const next = retimeSource(source, applied.json);
    return commit(next, read.op.op, opLabel(source, next, read.op));
  }
  function replace(next: unknown, base?: unknown) {
    if (base !== undefined && JSON.stringify(base) !== JSON.stringify(source)) {
      return refused([{ level: 'error', at: '(source)', message: lang === 'zh' ? '草稿已更新，请重新打开代码。' : 'The draft changed. Reload the code before saving.' }]);
    }
    return commit(retimeSource(source, next), 'outside', 'video.json');
  }
  function travel(back: boolean) {
    const step = (back ? undo : redo).at(-1);
    if (!step) return refused([]);
    if (back) {
      undo.pop();
      redo.push(step);
    } else {
      redo.pop();
      undo.push(step);
    }
    return accept(step, validate(back ? step.before : step.after), back ? 'undo' : 'redo');
  }

  const sceneFields = new Map(Object.entries(sample.scenes).map(([file, html]) => {
    const elements = DomUtils.findAll((node) => node.attribs['data-slot'] !== undefined, parseDocument(html).children);
    const slots = new Map<string, Omit<SceneSlot, 'segment'>>();
    for (const element of elements) {
      const name = element.attribs['data-slot'];
      if (name && !slots.has(name)) {
        const image = element.name === 'img';
        slots.set(name, { name, kind: image ? 'image' : 'text', value: image ? element.attribs.src ?? '' : DomUtils.textContent(element) });
      }
    }
    return [file, [...slots.values()]];
  }));
  const slots = () => (checked.resolved?.segments ?? []).flatMap(({ id, base }) => base.kind === 'scene'
    ? (sceneFields.get(base.src) ?? []).map((slot) => ({ ...slot, segment: id, value: base.slots?.[slot.name] ?? slot.value }))
    : []);
  return { state, apply, replace, travel, slots };
}
