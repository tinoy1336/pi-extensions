/**
 * io-guard/pend — a write that could not take the lock is PARKED, not lost and not
 * blocked on.
 *
 * A parked entry holds the whole proposed content plus the base it was written
 * against: the hash of the version the worker had read. Parking rather than waiting
 * keeps the worker's turn alive — nothing in this design ever blocks on another
 * worker — and it keeps the proposal recoverable when the holder releases.
 *
 * The base is a hash, and the body itself lives in the content-addressed spool, so
 * a parked entry is small and several proposals for one path stay cheap. An entry
 * without a spooled base can never be merged automatically and is reported instead;
 * merging against a base nobody read is the one outcome this must never produce.
 */
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { lockKey } from "./locks.ts";

export interface PendingEntry {
	id: string;
	path: string;
	worker: string;
	at: number;
	/** Hash of the version this proposal was written against, or "" when unknown. */
	baseHash: string;
	/** The proposed file content, base64 so binary-safe. */
	contentB64: string;
	attempts: number;
}

export type ParkOutcomeStatus =
	| "merged"
	| "conflict"
	| "merge-error"
	| "no-base"
	| "no-target"
	| "escalated"
	| "expired";

/** What happened to a parked proposal after it left the pending queue or failed a
 *  merge attempt. Kept durably so a worker that parked an edit can learn of the
 *  outcome and the foreman's io_status can show it after the pending file is gone. */
export interface ParkOutcome {
	id: string;
	path: string;
	worker: string;
	at: number;
	status: ParkOutcomeStatus;
	attempts: number;
	detail?: string;
	notifiedAt?: number;
}

export function pendingDir(root: string, path: string): string {
	return join(root, "pending", lockKey(path));
}

export function pendingPath(root: string, path: string, id: string): string {
	return join(pendingDir(root, path), `${id}.json`);
}

/** Park a proposal. The id carries the worker and the time so entries sort and a
 *  refusal can name the proposal it created. */
export function park(
	root: string,
	entry: { path: string; worker: string; baseHash: string; content: string },
): PendingEntry {
	const id = `${entry.worker}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const rec: PendingEntry = {
		id,
		path: entry.path,
		worker: entry.worker,
		at: Date.now(),
		baseHash: entry.baseHash,
		contentB64: Buffer.from(entry.content, "utf8").toString("base64"),
		attempts: 0,
	};
	const dir = pendingDir(root, entry.path);
	mkdirSync(dir, { recursive: true });
	const dest = pendingPath(root, entry.path, id);
	const tmp = `${dest}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(rec)}\n`);
	renameSync(tmp, dest);
	return rec;
}

export function listPending(root: string, path: string): PendingEntry[] {
	try {
		const dir = pendingDir(root, path);
		return readdirSync(dir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => {
				try {
					return JSON.parse(readFileSync(join(dir, f), "utf8")) as PendingEntry;
				} catch {
					return null;
				}
			})
			.filter((e): e is PendingEntry => !!e)
			.sort((a, b) => a.at - b.at);
	} catch {
		return [];
	}
}

export function readPendingContent(entry: PendingEntry): string {
	return Buffer.from(entry.contentB64, "base64").toString("utf8");
}

export function dropPending(root: string, entry: PendingEntry): void {
	try {
		unlinkSync(pendingPath(root, entry.path, entry.id));
	} catch {
		/* already applied or swept */
	}
}

/** Bump the attempt count so a proposal that keeps failing to merge is visible
 *  rather than retried forever. */
export function bumpAttempts(root: string, entry: PendingEntry): PendingEntry {
	const next = { ...entry, attempts: entry.attempts + 1 };
	try {
		const dest = pendingPath(root, entry.path, entry.id);
		const tmp = `${dest}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(next)}\n`);
		renameSync(tmp, dest);
	} catch {
		/* best effort */
	}
	return next;
}

export function outcomesDir(root: string): string {
	return join(root, "outcomes");
}

function outcomePath(root: string, id: string): string {
	return join(outcomesDir(root), `${id}.json`);
}

function writeOutcome(root: string, rec: ParkOutcome): void {
	try {
		mkdirSync(outcomesDir(root), { recursive: true });
		const dest = outcomePath(root, rec.id);
		const tmp = `${dest}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(rec)}\n`);
		renameSync(tmp, dest);
	} catch {
		/* outcome history is diagnostics-adjacent; a write failure must not break a write */
	}
}

/** Record the latest outcome for one parked proposal, replacing an earlier status
 *  for the same proposal id. */
export function recordOutcome(
	root: string,
	entry: { id: string; path: string; worker: string; attempts: number },
	status: ParkOutcomeStatus,
	detail?: string,
): ParkOutcome {
	// Same status at the same attempt count is the same event; keep its notification
	// stamp so a repeated drain does not re-notify the worker.
	try {
		const prev = JSON.parse(readFileSync(outcomePath(root, entry.id), "utf8")) as ParkOutcome;
		if (prev.status === status && prev.attempts === entry.attempts) return prev;
	} catch {
		/* no previous outcome */
	}
	const rec: ParkOutcome = {
		id: entry.id,
		path: entry.path,
		worker: entry.worker,
		at: Date.now(),
		status,
		attempts: entry.attempts,
		...(detail ? { detail } : {}),
	};
	writeOutcome(root, rec);
	return rec;
}

/** Every recorded parked-proposal outcome, oldest first. */
export function listAllOutcomes(root: string): ParkOutcome[] {
	const out: ParkOutcome[] = [];
	try {
		for (const f of readdirSync(outcomesDir(root))) {
			if (!f.endsWith(".json")) continue;
			try {
				const rec = JSON.parse(readFileSync(join(outcomesDir(root), f), "utf8")) as ParkOutcome;
				if (rec && typeof rec.id === "string" && typeof rec.status === "string") out.push(rec);
			} catch {
				/* skip debris */
			}
		}
	} catch {
		/* no outcomes yet */
	}
	return out.sort((a, b) => a.at - b.at);
}

/** Outcomes a worker has not yet been told about for one path, oldest first. */
export function listUnnotifiedOutcomes(root: string, worker: string, path: string): ParkOutcome[] {
	return listAllOutcomes(root).filter(
		(o) => o.worker === worker && o.path === path && o.notifiedAt === undefined,
	);
}

export function markOutcomeNotified(root: string, id: string): void {
	try {
		const parsed = JSON.parse(readFileSync(outcomePath(root, id), "utf8")) as ParkOutcome;
		writeOutcome(root, { ...parsed, notifiedAt: Date.now() });
	} catch {
		/* already gone or unreadable */
	}
}

/** Every pending entry under the root, for inspection. */
export function listAllPending(root: string): PendingEntry[] {
	const out: PendingEntry[] = [];
	try {
		const base = join(root, "pending");
		for (const dir of readdirSync(base)) {
			try {
				for (const f of readdirSync(join(base, dir))) {
					if (!f.endsWith(".json")) continue;
					try {
						out.push(JSON.parse(readFileSync(join(base, dir, f), "utf8")) as PendingEntry);
					} catch {
						/* skip debris */
					}
				}
			} catch {
				/* skip unreadable directory */
			}
		}
	} catch {
		/* nothing pending */
	}
	return out.sort((a, b) => a.at - b.at);
}
