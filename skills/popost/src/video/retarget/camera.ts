import type { CameraMeasure, CameraMove } from '../types';

/** Keep whole zooms only. A cut through a zoom must not replay its full scale change on either side. */
export const mapCameraMoves = (moves: CameraMeasure['moves'], at: (frame: number) => number, start: number, end: number): CameraMeasure['moves'] => {
  const mapped = moves?.map(m => ({ ...m, start: at(m.start), end: at(m.end) }))
    .filter(m => m.start >= start && m.end <= end && m.start < m.end);
  return mapped?.length ? mapped : undefined;
};

/** The score compares the mean rate over the entire shot, including holds before and after the zoom. */
export const retimeCamera = (camera: CameraMeasure, at: (frame: number) => number, start: number, end: number, fps: number): CameraMeasure => {
  if (!camera.moves?.length) return camera;
  const moves = mapCameraMoves(camera.moves, at, start, end);
  const first = moves?.[0], last = moves?.at(-1);
  if (!first || !last) return { ...camera, moves: undefined };
  const rate = (last.scale[1] / first.scale[0] - 1) * fps / (end - start);
  return { ...camera, moves, zoomPerS: Math.round(rate * 1e4) / 1e4 };
};

/** CameraMove uses segment-local frames. The measured focus can fall just outside the picture. */
export const pictureMoves = (camera: CameraMeasure, at: (frame: number) => number, start: number, length: number): CameraMove[] | undefined => {
  if (camera.kind !== 'move') return undefined;
  const moves = mapCameraMoves(camera.moves, at, start, start + length);
  if (!moves || moves.some(m => m.scale.some(s => s < 1 || s > 20))) return undefined;
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return moves.map((m): CameraMove => ({
    from: m.start - start, to: m.end - start, scale: m.scale,
    ...(m.focus ? { focus: [clamp(m.focus[0]), clamp(m.focus[1])] } : {}),
    ...(m.ease ? { ease: m.ease } : {}),
  }));
};
