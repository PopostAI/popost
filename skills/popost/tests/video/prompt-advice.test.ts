/**
 * What the words of a request say about how the shot should be built (generate/prompt-advice.ts): footage is asked
 * for as a clean full frame.
 */
import { describe, expect, it } from 'vitest';
import { drawnInAsked, promptAdvice } from '../../src/video/generate/prompt-advice';

describe('graphics asked for inside a clip', () => {
  it('are found in what a prompt asks for, not in what it rules out', () => {
    expect(drawnInAsked('A presenter at a desk, with a small round picture-in-picture of his face in the corner.')).toBe('picture-in-picture');
    expect(drawnInAsked('主播讲解，画面底部带字幕。')).toBe('字幕');
    expect(drawnInAsked('A presenter at a desk. No captions, no on-screen text, no watermark.')).toBeUndefined();
    expect(drawnInAsked('主播面向镜头讲解，不要字幕，没有水印。')).toBeUndefined();
    expect(drawnInAsked('A bottle with the brand logo printed on its label stands on a table.')).toBeUndefined();
  });

  it('earn a clip request a warning that points to a clean full frame', () => {
    const advice = promptAdvice([{ file: 'assets/host.mp4', prompt: 'A presenter talks to the camera, split-screen with the app on the left.', seconds: 6 }]);
    expect(advice.map((p) => p.level)).toEqual(['warning']);
    expect(advice[0]?.message).toContain('asks for "split-screen" inside the clip');
    expect(advice[0]?.fix).toContain('clean full frame');
  });
});
