/**
 * A request that failed for good, as a generator tells it (the POPOST_GEN_CMD contract, index.ts): with a non-zero exit
 * code it may print one JSON line { "error": { "code", "retryable"?, "reason"?, "refundedCredits"? } } besides its line
 * on stderr. materials reads it to give a refunded clip's credits back to the budget of the call, and to tell the agent
 * what to change before the request is sent again.
 */

/**
 * code: the platform's code (CONTENT_REJECTED, VIDEO_REQUEST_REJECTED, UPSTREAM_ERROR, ...). retryable: whether the
 * same request may pass when it is sent again. reason: what the model said was wrong. refundedCredits: what was given
 * back for it (a clip paid when it was sent, refunded when it failed).
 */
export interface Failure { code: string; retryable?: boolean; reason?: string; refundedCredits?: number }

/** The request failed and the generator said why (Failure). Its message is the generator's own line. */
export class GenerationFailed extends Error {
  override name = 'GenerationFailed';
  constructor(
    readonly failure: Failure,
    message: string,
  ) {
    super(message);
  }
}

/** The longest reason kept: the platform cuts its own at 400 characters. */
const REASON_CHARS = 400;

/** The failure a generator printed, with only the fields it is known to have; undefined when there is none. */
export const failureOf = (value: unknown): Failure | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.code !== 'string' || !v.code.trim()) return undefined;
  const refunded = typeof v.refundedCredits === 'number' && v.refundedCredits > 0 ? v.refundedCredits : undefined;
  const reason = typeof v.reason === 'string' && v.reason.trim() ? v.reason.trim().slice(0, REASON_CHARS) : undefined;
  return {
    code: v.code.trim(),
    ...(typeof v.retryable === 'boolean' ? { retryable: v.retryable } : {}),
    ...(reason ? { reason } : {}),
    ...(refunded !== undefined ? { refundedCredits: refunded } : {}),
  };
};
