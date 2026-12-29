/**
 * io-guard/reap — reclaiming the disk this system accumulates.
 *
 * Leftovers, each aged by LAST USE rather than by age of content:
 *
 *   - spooled read bodies under `base/`, whose timestamps are refreshed whenever
 *     the same content is read again, so a body still in play survives;
 *   - per-worker build roots under `build/<worker>/`, which exist to keep a
 *     worker's builds warm across resumes and are therefore only reclaimed when
 *     the worker has not used them for a long time, or when the total exceeds the
 *     build cap (oldest untouched first, live workers kept);
 *   - parked proposals under `pending/`, which are proposals rather than data and
 *     are useless once their context is gone; each records an `expired` outcome
 *     before it is removed, so the worker and io_status can still see it;
 *   - parked outcomes under `outcomes/`, which keep the same age policy.
 *
 * A root or body is NEVER reclaimed because a worker is merely idle: warm reuse is
 * the reason per-worker roots exist. Only age decides, and the caller chooses how
 * old is old.
 */
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { hookLog } from "@tinoy/pi-ext-lib";
import { buildRootPath } from "./claims.ts";
import { identityClaimLive } from "./identity.ts";
import { recordOutcome } from "./pend.ts";

export interface ReapReport {
	spoolBodies: number;
	buildRoots: number;
	pendingEntries: number;
	scratchDirs: number;
	outcomes: number;
	bytesFreed: number;
}

export interface ReapOptions {
	/** Build roots kept after the age sweep; older untouched roots go first. */
	maxBuildRoots?: number;
	/** Total build-root bytes kept after the age sweep; live workers are exempt. */
	maxBuildBytes?: number;
}

const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SCRATCH_MAX_AGE_MS = 3600 * 1000;
/** Bounds keep a fleet of workers from growing the store past the root disk. */
const DEFAULT_MAX_BUILD_ROOTS = 8;
const DEFAULT_MAX_BUILD_BYTES = 80 * 1024 * 1024 * 1024;

function ageMs(path: string): number | null {
	try {
		return Date.now() - statSync(path).mtimeMs;
	} catch {
		return null;
	}
}

/**
 * A build root's own mtime is stamped by the build package on every build, so
 * ageing a root by it measures last use without walking a warm tree.
 */
function newestMtime(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

function dirSize(path: string): number {
	let total = 0;
	try {
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			const p = join(path, entry.name);
			if (entry.isDirectory()) total += dirSize(p);
			else {
				try {
					total += statSync(p).size;
				} catch {
					/* vanished mid-walk */
				}
			}
		}
	} catch {
		/* unreadable: count nothing */
	}
	return total;
}

/** Remove one worker's build root and return the bytes freed. Best effort. */
export function pruneBuildRoot(root: string, worker: string): number {
	const path = buildRootPath(root, worker);
	const size = dirSize(path);
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		return 0;
	}
	return size;
}

/** Reclaim what has not been touched within `maxAgeMs`. Best effort throughout. */
export function reap(
	root: string,
	maxAgeMs = DEFAULT_MAX_AGE_MS,
	opts: ReapOptions = {},
): ReapReport {
	const report: ReapReport = {
		spoolBodies: 0,
		buildRoots: 0,
		pendingEntries: 0,
		scratchDirs: 0,
		outcomes: 0,
		bytesFreed: 0,
	};

	const sweep = (dir: string, kind: keyof ReapReport, limit: number, byNewest = false) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			const p = join(dir, name);
			const age = byNewest ? Date.now() - newestMtime(p) : ageMs(p);
			if (age === null || age < limit) continue;
			const size = dirSize(p);
			try {
				rmSync(p, { recursive: true, force: true });
				report[kind] += 1;
				report.bytesFreed += size;
			} catch {
				/* locked or already gone */
			}
		}
	};

	sweep(join(root, "base"), "spoolBodies", maxAgeMs);
	sweep(join(root, "build"), "buildRoots", maxAgeMs, true);

	// Cap pass: keep the build tree bounded even inside the age window. Live
	// workers keep their roots; the rest go oldest-touched first.
	const maxRoots = opts.maxBuildRoots ?? DEFAULT_MAX_BUILD_ROOTS;
	const maxBytes = opts.maxBuildBytes ?? DEFAULT_MAX_BUILD_BYTES;
	try {
		const candidates: { name: string; path: string; used: number; size: number }[] = [];
		let liveCount = 0;
		for (const name of readdirSync(join(root, "build"))) {
			const path = join(root, "build", name);
			try {
				if (!statSync(path).isDirectory()) continue;
			} catch {
				continue;
			}
			if (identityClaimLive(root, name)) {
				liveCount += 1;
				continue;
			}
			candidates.push({ name, path, used: newestMtime(path), size: dirSize(path) });
		}
		candidates.sort((a, b) => a.used - b.used);
		let totalBytes = candidates.reduce((sum, c) => sum + c.size, 0);
		let keptCount = candidates.length + liveCount;
		for (const c of candidates) {
			if (keptCount <= maxRoots && totalBytes <= maxBytes) break;
			try {
				rmSync(c.path, { recursive: true, force: true });
				report.buildRoots += 1;
				report.bytesFreed += c.size;
				totalBytes -= c.size;
				keptCount -= 1;
			} catch {
				/* locked or already gone */
			}
		}
	} catch {
		/* no build tree */
	}

	sweep(join(root, "scratch"), "scratchDirs", SCRATCH_MAX_AGE_MS);
	sweep(join(root, "outcomes"), "outcomes", maxAgeMs);

	// Pending entries live one level deeper, under a per-path directory.
	try {
		for (const pathDir of readdirSync(join(root, "pending"))) {
			const dir = join(root, "pending", pathDir);
			let entries: string[];
			try {
				entries = readdirSync(dir);
			} catch {
				continue;
			}
			for (const name of entries) {
				const p = join(dir, name);
				const age = ageMs(p);
				if (age === null || age < maxAgeMs) continue;
				try {
					const entry = JSON.parse(readFileSync(p, "utf8")) as {
						id?: unknown;
						path?: unknown;
						worker?: unknown;
						attempts?: unknown;
					};
					if (
						typeof entry.id === "string" &&
						typeof entry.path === "string" &&
						typeof entry.worker === "string"
					) {
						const attempts = typeof entry.attempts === "number" ? entry.attempts : 0;
						recordOutcome(
							root,
							{
								id: entry.id,
								path: entry.path,
								worker: entry.worker,
								attempts,
							},
							"expired",
							"untouched past the reap threshold",
						);
						hookLog("io-guard", "park-expired", {
							id: entry.id,
							path: entry.path,
							writer: entry.worker,
							attempts,
						});
					}
				} catch {
					/* unreadable debris still gets reaped */
				}
				try {
					rmSync(p, { force: true });
					report.pendingEntries += 1;
				} catch {
					/* already gone */
				}
			}
			// An empty per-path directory is debris too.
			try {
				if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
			} catch {
				/* leave it */
			}
		}
	} catch {
		/* nothing pending */
	}

	return report;
}
