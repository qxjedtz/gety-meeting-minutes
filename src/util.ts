export type FetchImpl = (
	url: string,
	init?: RequestInit,
) => Promise<Response>;

/** Convert UNIX seconds to RFC 3339 UTC. */
export function rfc3339FromSec(sec: number | string): string {
	const n = typeof sec === 'string' ? Number(sec) : sec;
	return new Date(n * 1000).toISOString();
}

/** Convert UNIX milliseconds to RFC 3339 UTC. */
export function rfc3339FromMs(ms: number | string): string {
	const n = typeof ms === 'string' ? Number(ms) : ms;
	return new Date(n).toISOString();
}

/** Truncate text with a marker when it exceeds `max` characters. */
export function capText(text: string, max: number): string {
	if (max <= 0 || text.length <= max) return text;
	return `${text.slice(0, max)}\n\n[... 内容过长已截断 ...]`;
}

export function toNumber(value: unknown, fallback: number): number {
	const n = typeof value === 'number'
		? value
		: typeof value === 'string'
		? Number(value)
		: NaN;
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Sleep that respects the abort signal; resolves even when aborted so the
 * caller can check `signal.aborted` at the next loop boundary.
 */
export function abortableSleep(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener('abort', () => {
			clearTimeout(timer);
			resolve();
		}, { once: true });
	});
}
