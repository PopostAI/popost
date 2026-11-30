/** Default output rate; an explicit target rate is validated separately. */
export const HIGH_RATE = 40;

export const projectFps = (sourceFps: number): number => {
  const fps = sourceFps > HIGH_RATE ? sourceFps / 2 : sourceFps;
  return Math.max(1, Math.round(fps));
};

/** Lock an output specification before converting any shots, events or speech to frames. */
export const targetFps = (sourceFps: number, requested?: number): number => {
  if (requested === undefined) return projectFps(sourceFps);
  if (!Number.isFinite(requested) || requested < 1 || requested > 120) throw new Error('Target fps must be a finite number from 1 to 120.');
  return requested;
};
