/**
 * fleet/leases — short-lived exclusive resource leases.
 *
 * An exclusive claim is a lifetime lock: a worker hired with `desktop` keeps it
 * until retirement. A lease carries the same single-holder guarantee for a bounded
 * window instead, so a build, restart or measurement token can be acquired and
 * released without holding it for the worker's whole life. Leases expire by their
 * own clock, and releasing one never changes the roster or the write guard.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const LEASES_PATH = join(process.env.HOME ?? "/root", ".local/pi/foreman/leases.json");
export const DEFAULT_LEASE_SECONDS = 300;
export const MAX_LEASE_SECONDS = 86_400;

export interface Lease {
	token: string;
	worker: string;
	sessionId: string;
	acquiredAt: number;
	expiresAt: number;
	note?: string;
}

interface LeaseFile {
	version: 1;
	leases: Lease[];
}

export type LeaseResult =
	| { ok: true; lease: Lease; renewed: boolean }
	| { ok: false; conflict?: Lease; message: string };

export function normalizeLeaseToken(
	raw: unknown,
): { ok: true; token: string } | { ok: false; message: string } {
	if (typeof raw !== "string") {
		return {
			ok: false,
			message: "lease needs token — a resource name such as build, restart or screen-input.",
		};
	}
	const token = raw.trim();
	if (!token) {
		return { ok: false, message: "lease needs token — a non-empty resource name." };
	}
	if (token === "none") {
		return { ok: false, message: 'lease token cannot be the "none" sentinel.' };
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(token)) {
		return {
			ok: false,
			message: `lease token ${JSON.stringify(token)} must be 1-64 characters of letters, digits, '.', '_', ':' or '-'.`,
		};
	}
	return { ok: true, token };
}

function validLease(value: unknown): value is Lease {
	if (!value || typeof value !== "object") return false;
	const l = value as Partial<Lease>;
	return (
		typeof l.token === "string" &&
		l.token.length > 0 &&
		typeof l.worker === "string" &&
		l.worker.length > 0 &&
		typeof l.sessionId === "string" &&
		typeof l.acquiredAt === "number" &&
		Number.isFinite(l.acquiredAt) &&
		typeof l.expiresAt === "number" &&
		Number.isFinite(l.expiresAt)
	);
}

function load(path: string): LeaseFile {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LeaseFile>;
		const leases = Array.isArray(parsed.leases) ? parsed.leases.filter(validLease) : [];
		return { version: 1, leases };
	} catch {
		return { version: 1, leases: [] };
	}
}

function save(path: string, file: LeaseFile): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
	renameSync(tmp, path);
}

/** Active leases only; expired rows are dropped from the returned list, and the
 *  next write prunes them from disk too. */
export function listActiveLeases(now = Date.now(), path = LEASES_PATH): Lease[] {
	return load(path)
		.leases.filter((l) => l.expiresAt > now)
		.sort((a, b) => a.token.localeCompare(b.token));
}

export function remainingSeconds(lease: Lease, now = Date.now()): number {
	return Math.max(0, Math.ceil((lease.expiresAt - now) / 1000));
}

export function acquireLease(
	input: { token: string; worker: string; sessionId: string; ttlSeconds?: number; note?: string },
	options: { now?: number; path?: string } = {},
): LeaseResult {
	const now = options.now ?? Date.now();
	const path = options.path ?? LEASES_PATH;
	const norm = normalizeLeaseToken(input.token);
	if (!norm.ok) return { ok: false, message: norm.message };
	const worker = input.worker.trim();
	if (!worker)
		return { ok: false, message: "lease acquire needs name — the worker holding the token." };
	const requestedTtl = input.ttlSeconds ?? DEFAULT_LEASE_SECONDS;
	if (typeof requestedTtl !== "number" || !Number.isFinite(requestedTtl) || requestedTtl <= 0) {
		return { ok: false, message: "lease ttlSeconds must be a positive number." };
	}
	if (requestedTtl > MAX_LEASE_SECONDS) {
		return {
			ok: false,
			message: `lease ttlSeconds ${requestedTtl} exceeds the ${MAX_LEASE_SECONDS}s ceiling.`,
		};
	}
	const active = listActiveLeases(now, path);
	const existing = active.find((l) => l.token === norm.token);
	if (existing && existing.worker !== worker) {
		return {
			ok: false,
			conflict: existing,
			message: `'${norm.token}' is leased by ${existing.worker} for another ${remainingSeconds(existing, now)}s (expires ${new Date(existing.expiresAt).toISOString()}).`,
		};
	}
	const ttlMs = Math.round(requestedTtl * 1000);
	const lease: Lease = existing
		? {
				...existing,
				expiresAt: now + ttlMs,
				...(input.note ? { note: input.note } : {}),
			}
		: {
				token: norm.token,
				worker,
				sessionId: input.sessionId,
				acquiredAt: now,
				expiresAt: now + ttlMs,
				...(input.note ? { note: input.note } : {}),
			};
	const next = active.filter((l) => l.token !== norm.token);
	next.push(lease);
	save(path, { version: 1, leases: next });
	return { ok: true, lease, renewed: existing !== undefined };
}

export function releaseLease(
	token: string,
	options: { worker?: string; now?: number; path?: string } = {},
): { ok: true; lease: Lease } | { ok: false; message: string } {
	const norm = normalizeLeaseToken(token);
	if (!norm.ok) return { ok: false, message: norm.message };
	const now = options.now ?? Date.now();
	const path = options.path ?? LEASES_PATH;
	const active = listActiveLeases(now, path);
	const found = active.find((l) => l.token === norm.token);
	if (!found) return { ok: false, message: `no active lease for '${norm.token}'.` };
	if (options.worker && found.worker !== options.worker) {
		return {
			ok: false,
			message: `lease '${norm.token}' is held by ${found.worker}, not ${options.worker}.`,
		};
	}
	save(path, { version: 1, leases: active.filter((l) => l.token !== norm.token) });
	return { ok: true, lease: found };
}

/** Release every active lease a worker holds — called when its claim is
 *  withdrawn on retirement or stop. */
export function releaseWorkerLeases(
	worker: string,
	options: { now?: number; path?: string } = {},
): Lease[] {
	const now = options.now ?? Date.now();
	const path = options.path ?? LEASES_PATH;
	const active = listActiveLeases(now, path);
	const mine = active.filter((l) => l.worker === worker);
	if (mine.length === 0) return [];
	save(path, { version: 1, leases: active.filter((l) => l.worker !== worker) });
	return mine;
}

/** First active lease on one of `tokens` held by another worker. */
export function leaseConflictFor(
	worker: string,
	tokens: string[],
	now = Date.now(),
	path = LEASES_PATH,
): Lease | null {
	if (tokens.length === 0) return null;
	const wanted = new Set(tokens);
	return (
		listActiveLeases(now, path).find((l) => l.worker !== worker && wanted.has(l.token)) ?? null
	);
}
