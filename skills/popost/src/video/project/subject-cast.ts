/**
 * Which pictures and clips of a project show a person of its cast (cast.json): what the generation request of the
 * file said ("cast": role ids, [] for no one), kept beside the file as <file>.cast.json by popost video materials;
 * for a file made before that receipt, the request list the inputs record names (production/inputs.json) when it is
 * still there, else the visible speaker its speech receipt names (<file>.speech.json: a clip in which someone speaks
 * on camera shows them). A file none of these speak of shows no one the tools know of: the agent says so with a
 * subject (types.ts Subject, "person").
 */
import { isRecord } from '../../providers/base';
import type { Runtime } from '../../runtime';

export const CAST_RECEIPT = '.cast.json';

/** Writes the cast a request named beside its file (absolute), when it is not there already as it is. */
export const writeCastReceipt = async (rt: Runtime, file: string, cast: readonly string[]): Promise<void> => {
  const text = JSON.stringify({ version: 1, cast: [...cast] }) + '\n';
  if ((await rt.fs.readText(file + CAST_RECEIPT).catch(() => '')) !== text) await rt.fs.writeFile(file + CAST_RECEIPT, text);
};

const readObject = async (rt: Runtime, file: string): Promise<Record<string, unknown> | undefined> => {
  try {
    const v: unknown = JSON.parse(await rt.fs.readText(file));
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

const roles = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...new Set(v as string[])] : undefined);

/** The cast of every file the request list of the inputs record names, by file as the requests write it. */
const listedCast = async (rt: Runtime, root: string): Promise<Map<string, string[]>> => {
  const inputs = await readObject(rt, rt.path.join(root, 'production', 'inputs.json'));
  const shown = isRecord(inputs?.shown) ? inputs.shown : undefined;
  const list = typeof shown?.requests === 'string' ? shown.requests : undefined;
  const out = new Map<string, string[]>();
  if (!list) return out;
  try {
    const v: unknown = JSON.parse(await rt.fs.readText(rt.path.resolve(root, list)));
    for (const r of Array.isArray(v) ? v : []) {
      const cast = isRecord(r) ? roles(r.cast) : undefined;
      if (isRecord(r) && typeof r.file === 'string' && cast) out.set(rt.path.normalize(r.file), cast);
    }
  } catch { /* the list was moved or removed: the receipts speak */ }
  return out;
};

/** The cast roles each of these files (paths in the project) shows; a file nothing speaks of is left out. root: absolute. */
export const castOf = async (rt: Runtime, root: string, files: readonly string[]): Promise<Map<string, string[]>> => {
  const listed = await listedCast(rt, root);
  const out = new Map<string, string[]>();
  for (const f of new Set(files)) {
    const full = rt.path.resolve(root, f);
    const receipt = roles((await readObject(rt, full + CAST_RECEIPT))?.cast);
    const speech = await readObject(rt, full + '.speech.json');
    const speakers = typeof speech?.speaker === 'string' ? speech.speaker.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const cast = receipt ?? listed.get(rt.path.normalize(f)) ?? speakers;
    if (cast?.length) out.set(f, cast);
  }
  return out;
};
