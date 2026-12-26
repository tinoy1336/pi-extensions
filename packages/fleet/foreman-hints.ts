/**
 * foreman-hints — model-facing guidance rewrites specific to a foreman session.
 *
 * context-mode denies a full-file `read` over its byte cap with a message naming
 * `ctx_execute`, which the foreman tool set does not contain. The denial is a
 * `tool_call` block, so Pi skips `tool_result` for it; the finalized error
 * `toolResult` message still passes through `message_end`, where fleet can replace
 * its text before persistence or the first request. Pure string helpers here keep
 * that rewrite unit-testable and fail-open.
 */

const CONTEXT_MODE_READ_DENY =
	/^context-mode: (\d+) B file, over the one-read limit\. Call ctx_execute\([\s\S]*\)$/;

/**
 * Rewrite context-mode's unactionable foreman read denial to the range-read advice
 * the session can actually follow. Returns null for every other text so callers
 * leave it untouched.
 */
export function rewriteContextModeReadDenial(text: string): string | null {
	const match = CONTEXT_MODE_READ_DENY.exec(text);
	if (!match) return null;
	const size = match[1];
	return `context-mode: ${size}-byte file, over the one-read limit. Read it in parts with the read tool using offset and limit (for example offset: 1, limit: 200); the ctx_* tools are not available in this session.`;
}
