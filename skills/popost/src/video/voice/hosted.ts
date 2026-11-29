import type { Runtime } from '../../runtime';
import { sha256 } from '../../core/util';
import { PopostClient } from '../../providers/api';
import { isRecord } from '../../providers/base';
import { AmbiguousSubmitError, PopostApiError } from '../../providers/errors';
import { operationKeyOf, speechAnswerOf, type SpeechAnswer } from '../hosted-api';
import { downloadPaid } from '../paid-download';
import { sendIdempotent } from '../submit-retry';
import type { PriceItem, Wallet } from '../wallet';
import type { Speaker } from './index';

const clip = (text: string): string => (text.length > 40 ? text.slice(0, 39) + '…' : text);

export interface HostedVoice {
  id: string; name: string; description: string; language: string; official: boolean;
  sampleUrl: string; defaultFor: 'male' | 'female' | null; cloneState: string;
}
const client = (rt: Runtime) => new PopostClient(rt, { timeoutSec: 180 });
export const hasHostedVoice = (rt: Runtime): boolean => client(rt).hasKey();
export const hostedVoicePage = async (rt: Runtime, scope = 'all', page = 1) => {
  const data = await client(rt).request('GET', '/voices', { query: { scope, page: String(page), pageSize: '100' } });
  if (!isRecord(data) || !Array.isArray(data.items) || typeof data.total !== 'number') throw new Error('Invalid voice catalog response.');
  return { items: data.items as HostedVoice[], total: data.total };
};
export const selectHostedVoice = async (rt: Runtime, selector = 'default-male'): Promise<HostedVoice> => {
  const key = selector.replace(/^popost:/, '');
  const gender = ['male', 'default-male'].includes(key) ? 'male' : ['female', 'default-female'].includes(key) ? 'female' : null;
  for (let page = 1; ; page += 1) {
    const result = await hostedVoicePage(rt, 'all', page);
    const match = result.items.find((voice) => gender ? voice.defaultFor === gender : voice.id === key);
    if (match) return match;
    if (!result.items.length || page * 100 >= result.total) break;
  }
  throw new Error('The selected voice or configured default is unavailable. Run popost video voice list and choose an available voice.');
};
export const quoteHostedVoice = async (rt: Runtime, voiceId: string, text: string): Promise<number> => {
  const result = await client(rt).request('POST', '/voices/quote', { body: { voiceId, text } });
  if (!isRecord(result) || typeof result.credits !== 'number' || !Number.isSafeInteger(result.credits) || result.credits < 0) throw new Error('Invalid voice quote.');
  return result.credits;
};
/**
 * The WAV at a signed link (a spoken line, a voice's sample), tried again after a failure on the way (paid-download.ts);
 * again: the last sentence of the error, what the user can do (a paid line says it is downloaded without a new charge).
 */
export const downloadVoiceAudio = async (rt: Runtime, url: string, out: string, again = 'Run the same command again.'): Promise<void> => {
  const bytes = await downloadPaid(rt, url, { what: 'the voice audio', again, maxBytes: 50 * 1024 * 1024 });
  const tag = (a: number, b: number) => String.fromCharCode(...bytes.subarray(a, b));
  if (tag(0, 4) !== 'RIFF' || tag(8, 12) !== 'WAVE' || bytes.length <= 44) throw new Error('The speech service did not return a WAV recording.');
  await rt.fs.writeFile(out, bytes);
};
export const hostedOperationKey = (voiceId: string, text: string, speed: number, out: string): string => operationKeyOf({ voiceId, text, speed, out });
const SPEECH_HINT = 'Run the same command again: the same line in the same voice sends the same operation key, which is never charged twice.';
const LINE_AGAIN = 'Run the same command again: the line is paid for, and the same line in the same voice is downloaded again without a new charge.';
/** The platform answers a key whose line it is still speaking as busy (RATE_LIMITED): a later try waits for it. */
const busy = (error: unknown): boolean => error instanceof PopostApiError && error.code === 'RATE_LIMITED';
/**
 * POST /voices/speech, charged once per operation key: an unknown outcome, or an answer without the recording, is asked
 * again with the same body (sendIdempotent) before it throws AmbiguousSubmitError.
 */
const speak = (rt: Runtime, body: Record<string, unknown>): Promise<SpeechAnswer> =>
  sendIdempotent(rt, async () => {
    const data = await client(rt).request('POST', '/voices/speech', { body, ambiguous: true, hint: SPEECH_HINT });
    try {
      return speechAnswerOf(data);
    } catch {
      throw new AmbiguousSubmitError('popost.ai answered without the recording, so whether it spoke the line is unknown. ' + SPEECH_HINT);
    }
  }, { stillWorking: busy });
/**
 * Speaks text into the WAV at out and returns the credits charged. The platform's word times go beside it, as
 * <out>.words.json { "words": [{ "text", "start", "end" }] } in seconds from the start of the WAV (speakLines reads
 * them); an answer without them removes an older file there, so a clip never keeps the words of another.
 */
export const hostedSpeech = async (rt: Runtime, voice: HostedVoice, text: string, out: string, wallet: Wallet, speed = 1, operationPath = out) => {
  const credits = await quoteHostedVoice(rt, voice.id, text);
  wallet.check(credits, 'Speaking "' + clip(text) + '" with popost.ai');
  const operationKey = hostedOperationKey(voice.id, text, speed, operationPath);
  const result = await speak(rt, { voiceId: voice.id, text, operationKey, maxCredits: credits, speed });
  await downloadVoiceAudio(rt, result.audioUrl, out, LINE_AGAIN);
  const words = result.words.map(({ text: t, start, end }) => ({ text: t, start, end }));
  if (words.length) await rt.fs.writeFile(out + '.words.json', JSON.stringify({ words }, null, 1) + '\n');
  else await rt.fs.rm(out + '.words.json');
  await rt.fs.writeFile(out + '.voice.json', JSON.stringify({ version: 1, voiceId: voice.id, text, operationKey, audioSha256: sha256(await rt.fs.readFile(out)), tool: 'popost-hosted-voice' }, null, 2));
  wallet.pay(result.chargedCredits);
  return result.chargedCredits;
};
/** popost.ai's speaker: every line is quoted and paid within `wallet` (wallet.ts). */
export const hostedSpeaker = (rt: Runtime, wallet: Wallet): Speaker => ({
  speak: async (text, out, options = {}) => {
    await hostedSpeech(rt, await selectHostedVoice(rt, options.voice), text, out, wallet, options.speed ?? 1);
  },
});
/** What speaking `lines` in `voice` costs (free quotes), one item a line that has words. */
export const speechPrice = async (rt: Runtime, lines: readonly string[], voice?: string): Promise<PriceItem[]> => {
  const spoken = lines.map((l) => l.trim()).filter(Boolean);
  if (!spoken.length) return [];
  const chosen = await selectHostedVoice(rt, voice);
  const items: PriceItem[] = [];
  for (const text of spoken) items.push({ kind: 'speech', what: '"' + clip(text) + '" in the voice ' + chosen.name, credits: await quoteHostedVoice(rt, chosen.id, text) });
  return items;
};
