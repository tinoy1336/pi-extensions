/**
 * io-guard — per-worker coordination for a crew sharing one tree.
 *
 * Worker side (hooks only, no tools): records what this worker read, and guards
 * what it writes. Foreman side (the same file, one tool): inspection and the
 * atomic reclaim of a claim.
 *
 * A write is allowed only when all of the following hold:
 *   - the path is inside the worker's CURRENT claim (read from the claim record,
 *     not from the hire-time binding, which a resume leaves stale);
 *   - the claim has not been reclaimed underneath it (generation check);
 *   - for a whole-file `write`, a TRUSTED version of the path was recorded and the
 *     file still hashes to it, so the worker is not overwriting changes it never
 *     saw. An anchored `edit` needs no trusted record: its anchors are checked
 *     against the current content, so a stale anchor refuses and disjoint edits
 *     stay safe;
 *   - the per-write lock is free, giving this processor exclusive access for the
 *     duration of the write. A lock held by this same worker's own in-flight call
 *     is refused without parking; a lock held by another worker is PARKED, not
 *     dropped: the proposal and the version it was based on are stored, and the
 *     holder's release merges it.
 * Locks release when the tool settles (`tool_result`) or ends without one
 * (`tool_execution_end`, for a blocked or aborted call), with the helper TTL and
 * shutdown as backstops. Parked proposals record durable outcomes (merged,
 * conflicted, escalated, expired) that io_status and the worker's next write see.
 *
 * The index gets the same treatment, because a staged path is a write the write hook
 * never sees: `git add`, `git stage`, `git commit <paths>` and `git rm --cached` are
 * checked against the same claim, with the same refusal and the same escape route.
 * A verb that names no path (a bare `git commit`, `git commit -a`) and every
 * read-only verb are untouched.
 *
 * Every refusal fails CLOSED. An unreadable claim, an untrusted or missing
 * version record, an unresolvable pathspec, a guard error: all refuse rather than
 * allow.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hookLog } from "@tinoy/pi-ext-lib";
import { Type } from "typebox";
import { ioRoot, readClaim, reclaimClaim } from "./claims.ts";
import { identityFromBindings, identityHolder } from "./identity.ts";
import {
	type HeldLock,
	readHolder,
	release,
	releaseAll,
	tryAcquire,
	tryAcquireWithGrace,
} from "./locks.ts";
import type { ParkOutcome } from "./pend.ts";
import {
	bumpAttempts,
	dropPending,
	listAllOutcomes,
	listAllPending,
	listPending,
	listUnnotifiedOutcomes,
	markOutcomeNotified,
	park,
	readPendingContent,
	recordOutcome,
} from "./pend.ts";
import {
	absoluteGlobs,
	canonicalPath,
	isAlwaysAllowed,
	isFullRead,
	pathInScope,
	wasTruncated,
} from "./predicates.ts";
import { reap } from "./reap.ts";
import { type StageRequest, stagedPaths } from "./staging.ts";
import {
	captureForVersion,
	hashOf,
	readBody,
	SIZE_CAP,
	sameStamp,
	spoolBody,
	statStamp,
	VersionRegistry,
} from "./versions.ts";

const IO_ROOT = ioRoot();
const MAX_MERGE_ATTEMPTS = 3;

type HeldWrite = { toolCallId: string; path: string; lock: HeldLock };

/** One actionable line for a parked proposal's outcome, shared by tool-result
 *  guidance and write refusals. */
function describeOutcome(outcome: ParkOutcome): string {
	switch (outcome.status) {
		case "merged":
			return `io-guard: your parked change ${outcome.id} for ${outcome.path} was MERGED into the file. Re-read ${outcome.path} in full before your next whole-file write; anchored edits apply to the merged content.`;
		case "conflict":
			return `io-guard: your parked change ${outcome.id} for ${outcome.path} CONFLICTED with the current file and remains PARKED (attempts=${outcome.attempts}/${MAX_MERGE_ATTEMPTS}). Re-read ${outcome.path} and re-apply it yourself if still needed.`;
		case "expired":
			return `io-guard: your parked change ${outcome.id} for ${outcome.path} EXPIRED before it could be merged. Re-apply it yourself if still needed.`;
		case "escalated":
			return `io-guard: your parked change ${outcome.id} for ${outcome.path} could not be merged after ${outcome.attempts} attempts and remains PARKED. Re-read ${outcome.path} and re-apply it yourself, or report the block to the foreman.`;
		default:
			return `io-guard: your parked change ${outcome.id} for ${outcome.path} could not be merged (${outcome.status}${outcome.detail ? `: ${outcome.detail}` : ""}) and remains PARKED. Re-read ${outcome.path} and re-apply it yourself if still needed.`;
	}
}

type ToolResult = { block?: boolean; reason?: string };

function refuse(reason: string): ToolResult {
	return { block: true, reason };
}

/** The one route that extends a scope. Shared by the write refusal and the staging
 *  refusal so a worker reads the same sentence at either door. */
const CLAIM_ESCAPE =
	"A path the work really needs is extended only by the foreman, through the supervisor channel: ask it with contact_supervisor, and it widens the claim with fleet widen, naming that request's id. Never retry the write and never route around it.";

/** The refusal for a path outside the claim, and the reason it names the index: a
 *  staged path is committed under whoever runs the commit, not under the worker that
 *  wrote it. */
function outsideClaim(worker: string, claim: string[], request: StageRequest): string {
	const owns = claim.join(", ") || "none";
	if (request.path === null) {
		return `refused: the pathspec '${request.pathspec}' in \`git ${request.verb}\` cannot be resolved to a path, so staging it cannot be checked. Name the paths literally. ${CLAIM_ESCAPE}`;
	}
	return `refused: ${request.path} is outside ${worker}'s claim (${owns}), so \`git ${request.verb}\` is refused: staging it would carry another worker's path into the index under this run. ${CLAIM_ESCAPE}`;
}

/** Apply an edit's anchors to the current content, refusing anything ambiguous. */
function applyEdits(
	content: string,
	input: Record<string, unknown>,
): { ok: true; text: string } | { ok: false; reason: string } {
	const raw = Array.isArray(input.edits)
		? (input.edits as Array<{ oldText?: unknown; newText?: unknown }>)
		: [];
	const list: Array<{ oldText: string; newText: string }> =
		raw.length > 0
			? raw
					.filter((e) => typeof e?.oldText === "string" && typeof e?.newText === "string")
					.map((e) => ({ oldText: e.oldText as string, newText: e.newText as string }))
			: typeof input.oldText === "string" && typeof input.newText === "string"
				? [{ oldText: input.oldText, newText: input.newText }]
				: [];
	if (list.length === 0) return { ok: false, reason: "the call carries no usable edit anchors" };
	let text = content;
	for (const e of list) {
		if (e.oldText === "") return { ok: false, reason: "an edit anchor is empty" };
		const occurrences = text.split(e.oldText).length - 1;
		if (occurrences === 0)
			return {
				ok: false,
				reason: "an edit anchor is no longer present in the file — re-read it and re-apply",
			};
		if (occurrences > 1)
			return {
				ok: false,
				reason: `an edit anchor matches ${occurrences} times, so the target is ambiguous — re-read it and name more context`,
			};
		text = text.replace(e.oldText, e.newText);
	}
	return { ok: true, text };
}

/** Replace a file with new content atomically. */
function atomicReplace(path: string, text: string): boolean {
	try {
		const tmp = `${path}.ioguard-${process.pid}`;
		writeFileSync(tmp, text);
		renameSync(tmp, path);
		return true;
	} catch {
		return false;
	}
}

export default function (pi: ExtensionAPI): void {
	const identity = identityHolder(IO_ROOT);
	const registry = new VersionRegistry();
	const preRead = new Map<string, { size: number; mtimeMs: number } | null>();
	const heldLocks = new Map<string, HeldWrite>();
	let pinnedGeneration: number | null = null;

	function ownLockFor(path: string): HeldWrite | undefined {
		for (const held of heldLocks.values()) {
			if (held.path === path && !held.lock.released) return held;
		}
		return undefined;
	}

	/** Surface unseen parked outcomes for this worker/path, marking them delivered. */
	function takeOutcomeNotices(worker: string, path: string): string[] {
		const unseen = listUnnotifiedOutcomes(IO_ROOT, worker, path);
		for (const outcome of unseen) markOutcomeNotified(IO_ROOT, outcome.id);
		return unseen.map(describeOutcome);
	}

	// Identity is resolved EAGERLY, and a process that carries a crew worker's
	// binding without owning that identity is recorded here. An inert guard on a real
	// worker is the worst failure this system has: every write unguarded, and nothing
	// saying so. `envSaysCrew` makes that state refusable and visible.
	const envBinding = identityFromBindings(process.env.PI_SUBAGENT_EXTENSION_BINDINGS, process.pid);
	const envSaysCrew = process.env.PI_SUBAGENT_CHILD === "1" && envBinding !== null;
	const ownedIdentity = identity.get();
	if (envSaysCrew && !ownedIdentity) {
		hookLog("io-guard", "inert", {
			worker: envBinding?.worker,
			reason: "another process owns this worker identity",
		});
	}

	// ── read side ────────────────────────────────────────────────────────────
	pi.on("tool_call", (event: unknown) => {
		try {
			const ev = event as { toolName?: string; toolCallId?: string; input?: { path?: string } };
			if (ev.toolName !== "read") return;
			const path = ev.input?.path;
			if (!path) return;
			if (!identity.get()) return;
			const id = ev.toolCallId ?? "unknown";
			preRead.set(id, statStamp(canonicalPath(path, process.cwd())));
			if (preRead.size > 256) {
				const oldest = preRead.keys().next().value;
				if (oldest !== undefined) preRead.delete(oldest);
			}
			return;
		} catch {
			return;
		}
	});

	pi.on("tool_result", (event: unknown) => {
		try {
			const ev = event as {
				toolName?: string;
				toolCallId?: string;
				isError?: boolean;
				details?: unknown;
				input?: { path?: string; offset?: number; limit?: number };
			};
			if (ev.toolName !== "read" || ev.isError) return;
			const me = identity.get();
			if (!me) return;
			const raw = ev.input?.path;
			if (!raw) return;
			const path = canonicalPath(raw, process.cwd());

			const id = ev.toolCallId ?? "unknown";
			const before = preRead.get(id) ?? null;
			preRead.delete(id);

			// Capture first: the read that produces the hash must sit inside the
			// bracket, with a stamp taken before the tool ran and one taken now.
			const got = captureForVersion(path, SIZE_CAP);
			if (!got) return;
			const after = statStamp(path);
			const trusted = sameStamp(before, got.facts) && sameStamp(got.facts, after);

			const claim = readClaim(IO_ROOT, me.worker);
			// Pin the generation at the FIRST sight of the claim, read or write. A claim
			// reclaimed before this worker ever wrote must still stop it; pinning only on a
			// write would let it adopt the reclaimed generation and write into a scope the
			// foreman had already withdrawn.
			if (claim && pinnedGeneration === null) pinnedGeneration = claim.generation;
			const globs = absoluteGlobs(claim?.owns ?? me.owns, process.cwd());
			const full = isFullRead(ev.input?.offset, ev.input?.limit) && !wasTruncated(ev.details);
			const inScope = pathInScope(path, globs);
			let spooled = false;
			if (trusted && full && inScope && got.body !== null)
				spooled = spoolBody(IO_ROOT, got.facts.hash, got.body);

			registry.record(path, got.facts, spooled, trusted);
			hookLog("io-guard", "version", {
				worker: me.worker,
				path,
				trusted,
				full,
				inScope,
				spooled,
				bytes: got.facts.size,
				hashPrefix: got.facts.hash.slice(0, 8),
			});
			return;
		} catch {
			return;
		}
	});

	// ── write side ───────────────────────────────────────────────────────────
	pi.on("tool_call", async (event: unknown) => {
		try {
			const ev = event as {
				toolName?: string;
				toolCallId?: string;
				input?: Record<string, unknown>;
			};
			if (ev.toolName !== "write" && ev.toolName !== "edit") return;
			const me = identity.get();
			if (!me) {
				if (envSaysCrew) {
					return refuse(
						`refused: this process carries crew worker '${envBinding?.worker}'s binding but does not own that identity (another process does), so the guard cannot check this write. Do not work around it — report to the foreman.`,
					);
				}
				return; // not a crew worker at all: not this guard's business
			}
			const rawPath = typeof ev.input?.path === "string" ? (ev.input.path as string) : "";
			if (!rawPath) return refuse("refused: the call carries no path to write.");
			const path = canonicalPath(rawPath, process.cwd());
			const toolCallId =
				typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : `path:${path}`;

			const claim = readClaim(IO_ROOT, me.worker);
			if (!claim) {
				// A worker with no claim record cannot be checked, and an unchecked write
				// is exactly what this guard exists to prevent.
				return refuse(
					`refused: no claim record for '${me.worker}' — the dispatcher owns claims, so this write cannot be authorised.`,
				);
			}
			if (pinnedGeneration === null) pinnedGeneration = claim.generation;
			else if (claim.generation !== pinnedGeneration) {
				return refuse(
					`refused: ${me.worker}'s claim was RECLAIMED (generation ${pinnedGeneration} → ${claim.generation}) — this process no longer owns that scope. Stop and report to the foreman.`,
				);
			}
			// Ownership is checked BEFORE the allowlist, so a reclaimed worker keeps no
			// write surface at all — not even its own handoff.
			if (
				!pathInScope(path, absoluteGlobs(claim.owns, process.cwd())) &&
				!isAlwaysAllowed(path, me.worker, homedir(), join(IO_ROOT, "tmp", me.worker))
			) {
				return refuse(
					`refused: ${path} is outside ${me.worker}'s claim (${claim.owns.join(", ") || "none"}). ${CLAIM_ESCAPE}`,
				);
			}

			// Work out the content this call would write, before judging versions.
			const currentBytes = existsSync(path) ? readFileSync(path) : null;
			const current = currentBytes ? currentBytes.toString("utf8") : null;
			let proposed: string;
			if (ev.toolName === "write") {
				if (typeof ev.input?.content !== "string")
					return refuse("refused: the call carries no content to write.");
				proposed = ev.input.content as string;
			} else {
				if (current === null)
					return refuse(`refused: ${path} does not exist, so there is nothing to edit.`);
				const applied = applyEdits(current, ev.input ?? {});
				if (!applied.ok) return refuse(`refused: ${applied.reason}`);
				proposed = applied.text;
			}

			// Version check. A whole-file write must be based on the exact version the
			// worker read. An ANCHORED edit needs no such record: its anchors were just
			// checked against the CURRENT content, so two workers editing disjoint regions
			// of one file both succeed — which is the common case, and the reason anchors
			// exist rather than a plain overwrite.
			if (current !== null && ev.toolName === "write") {
				const rec = registry.get(path);
				if (!rec?.trusted) {
					const notices = takeOutcomeNotices(me.worker, path);
					const suffix = notices.length > 0 ? ` ${notices.join(" ")}` : "";
					return refuse(
						`refused: no trusted version of ${path} recorded in this session — read ${path} in full before writing so the guard can tell whether it moved.${suffix}`,
					);
				}
				const now = captureForVersion(path, SIZE_CAP);
				if (!now || now.facts.hash !== rec.hash) {
					const notices = takeOutcomeNotices(me.worker, path);
					const suffix = notices.length > 0 ? ` ${notices.join(" ")}` : "";
					return refuse(
						`refused: ${path} changed since you read it (version ${rec.hash.slice(0, 8)} → ${now ? now.facts.hash.slice(0, 8) : "unreadable"}). Re-read it in full and re-apply.${suffix}`,
					);
				}
			}

			// Per-write lock, held across execution.
			const got = await tryAcquire(IO_ROOT, path, { worker: me.worker, pid: process.pid });
			if (!got.ok) {
				const holder = got.holder ?? readHolder(IO_ROOT, path);
				const own = ownLockFor(path);
				if (own || holder?.worker === me.worker) {
					const inCall = own ? ` (tool call ${own.toolCallId})` : "";
					hookLog("io-guard", "own-lock", {
						worker: me.worker,
						path,
						toolCallId,
						inFlight: own?.toolCallId,
					});
					return refuse(
						`refused: ${path} already has your own write in flight${inCall}; this call was NOT run and NOT parked. Wait for that write to finish, then re-read ${path} and apply this change in a new call.`,
					);
				}
				const age = holder?.since
					? `${Math.round((Date.now() - holder.since) / 1000)}s`
					: "unknown";
				const parked = park(IO_ROOT, {
					path,
					worker: me.worker,
					baseHash: currentBytes ? hashOf(currentBytes) : "",
					content: proposed,
				});
				hookLog("io-guard", "park", {
					worker: me.worker,
					path,
					holder: holder?.worker ?? "unknown",
					age,
					id: parked.id,
				});
				const notices = takeOutcomeNotices(me.worker, path);
				const suffix = notices.length > 0 ? ` ${notices.join(" ")}` : "";
				return refuse(
					`refused: ${path} is held by ${holder?.worker ?? "another worker"} for ${age}. Your change is PARKED (${parked.id}) and will be merged when the holder releases. Continue with other work, or report the block to the foreman — do not retry in a loop.${suffix}`,
				);
			}
			heldLocks.set(toolCallId, { toolCallId, path, lock: got.lock });
			return;
		} catch (e) {
			// Fail closed: an error in the guard must never authorise a write.
			return refuse(
				`refused: the io guard could not verify this write (${String(e).slice(0, 120)}) — reporting rather than writing.`,
			);
		}
	});

	pi.on("tool_result", async (event: unknown) => {
		try {
			const ev = event as {
				toolName?: string;
				toolCallId?: string;
				isError?: boolean;
				input?: { path?: string };
				content?: Array<
					{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
				>;
			};
			if (ev.toolName !== "write" && ev.toolName !== "edit") return;
			const me = identity.get();
			if (!me) return;
			const rawPath = typeof ev.input?.path === "string" ? (ev.input.path as string) : "";
			if (!rawPath) return;
			const path = canonicalPath(rawPath, process.cwd());
			const toolCallId =
				typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : `path:${path}`;

			const held = heldLocks.get(toolCallId);
			hookLog("io-guard", "write-done", {
				worker: me.worker,
				path,
				hadLock: !!held,
				held: heldLocks.size,
			});
			if (held) {
				heldLocks.delete(toolCallId);
				release(held.lock);
			}
			// Adopt the new content as this worker's baseline ONLY when the guard itself
			// allowed this write and the tool reported success. Recording after a failed or
			// aborted call would re-base the worker on content it never wrote, and its next
			// whole-file write would then silently clobber whatever landed in between.
			if (held && ev.isError !== true) {
				const got = captureForVersion(path, SIZE_CAP);
				if (got) {
					registry.record(
						path,
						got.facts,
						got.body !== null ? spoolBody(IO_ROOT, got.facts.hash, got.body) : false,
						true,
					);
				}
			}
			const messages: string[] = [];
			try {
				messages.push(...(await drainPending(me.worker, path)));
			} catch {
				/* drain failures must not break the write */
			}
			messages.push(...takeOutcomeNotices(me.worker, path));
			if (messages.length > 0) {
				const existing = Array.isArray(ev.content) ? ev.content : [];
				return {
					content: [...existing, ...messages.map((text) => ({ type: "text" as const, text }))],
				};
			}
			return;
		} catch {
			return;
		}
	});

	// A tool call that was allowed here and then blocked by a later extension, or
	// aborted before execution, never reaches `tool_result`; pi always ends it with
	// `tool_execution_end`. Releasing here keeps an abandoned call from stranding its
	// lock until the helper TTL, without touching a call whose `tool_result` already
	// released it.
	pi.on("tool_execution_end", (event: unknown) => {
		try {
			const ev = event as { toolCallId?: string };
			if (typeof ev.toolCallId !== "string") return;
			const held = heldLocks.get(ev.toolCallId);
			if (!held) return;
			heldLocks.delete(ev.toolCallId);
			release(held.lock);
			hookLog("io-guard", "lock-released", {
				worker: identity.get()?.worker,
				path: held.path,
				toolCallId: ev.toolCallId,
				reason: "execution-end",
				held: heldLocks.size,
			});
		} catch {
			return;
		}
	});

	// ── staging side: the paths a git verb names to the index ────────────────
	// A staged path is committed under whoever runs the commit, not under the worker
	// that wrote it, so an out-of-claim stage is refused exactly as an out-of-claim
	// write is. Reads the record and the pinned generation the write path uses, so a
	// reclaimed claim stops staging too.
	pi.on("tool_call", (event: unknown) => {
		try {
			const ev = event as { toolName?: string; input?: { command?: unknown } };
			if (ev.toolName !== "bash") return;
			const command = typeof ev.input?.command === "string" ? (ev.input.command as string) : "";
			if (!command) return;
			const staged = stagedPaths(command, process.cwd());
			if (staged.length === 0) return;
			const me = identity.get();
			if (!me) {
				if (envSaysCrew) {
					return refuse(
						`refused: this process carries crew worker '${envBinding?.worker}'s binding but does not own that identity (another process does), so the guard cannot check this staging command. Do not work around it — report to the foreman.`,
					);
				}
				return; // not a crew worker at all: not this guard's business
			}
			const claim = readClaim(IO_ROOT, me.worker);
			if (!claim) {
				return refuse(
					`refused: no claim record for '${me.worker}' — staging is checked against it, so this command cannot be authorised.`,
				);
			}
			if (pinnedGeneration === null) pinnedGeneration = claim.generation;
			else if (claim.generation !== pinnedGeneration) {
				return refuse(
					`refused: ${me.worker}'s claim was RECLAIMED (generation ${pinnedGeneration} → ${claim.generation}) — this process no longer owns that scope. Stop and report to the foreman.`,
				);
			}
			const globs = absoluteGlobs(claim.owns, process.cwd());
			for (const request of staged) {
				if (
					request.path !== null &&
					(pathInScope(request.path, globs) ||
						isAlwaysAllowed(request.path, me.worker, homedir(), join(IO_ROOT, "tmp", me.worker)))
				)
					continue;
				hookLog("io-guard", "stage-refused", {
					worker: me.worker,
					verb: request.verb,
					pathspec: request.pathspec.slice(0, 200),
					resolved: request.path,
				});
				return refuse(outsideClaim(me.worker, claim.owns, request));
			}
			return;
		} catch (e) {
			// Fail closed, as every other refusal here does.
			return refuse(
				`refused: the io guard could not verify this staging command (${String(e).slice(0, 120)}) — reporting rather than staging.`,
			);
		}
	});

	// ── merge parked proposals after a release ───────────────────────────────
	// The drain is itself a WRITER, so it takes the same lock as any other write:
	// applying a merge under someone else's lock is exactly the interleaving the
	// lock exists to prevent. If the lock cannot be taken, the proposals stay parked.
	async function drainPending(worker: string, path: string): Promise<string[]> {
		const messages: string[] = [];
		const entries = listPending(IO_ROOT, path);
		if (entries.length === 0) return messages;
		const scratch = join(IO_ROOT, "scratch", worker, "merge");
		try {
			mkdirSync(scratch, { recursive: true });
		} catch {
			return messages;
		}
		for (const entry of entries) {
			if (entry.attempts >= MAX_MERGE_ATTEMPTS) {
				recordOutcome(IO_ROOT, entry, "escalated", `after ${entry.attempts} attempts`);
				hookLog("io-guard", "park-escalated", {
					worker,
					path,
					id: entry.id,
					writer: entry.worker,
					attempts: entry.attempts,
				});
				continue;
			}
			const acquired = await tryAcquireWithGrace(IO_ROOT, path, { worker, pid: process.pid });
			if (!acquired.ok) {
				hookLog("io-guard", "park-waiting", { worker, path, id: entry.id, writer: entry.worker });
				break; // someone else is writing this path; leave the proposals parked
			}
			try {
				const base = entry.baseHash ? readBody(IO_ROOT, entry.baseHash) : null;
				if (!base) {
					// Never merge against a base nobody read.
					const next = bumpAttempts(IO_ROOT, entry);
					recordOutcome(IO_ROOT, next, "no-base", "the base version was not spooled");
					hookLog("io-guard", "park-no-base", { worker, path, id: entry.id, writer: entry.worker });
					continue;
				}
				const current = existsSync(path) ? readFileSync(path) : Buffer.from("");
				// A missing target is not mergeable context: diffing against an empty "ours"
				// reads as "we deleted everything", and a clean merge would then resurrect a
				// file that was deliberately removed.
				if (!existsSync(path)) {
					const next = bumpAttempts(IO_ROOT, entry);
					recordOutcome(IO_ROOT, next, "no-target", "the target file no longer exists");
					hookLog("io-guard", "park-no-target", {
						worker,
						path,
						id: entry.id,
						writer: entry.worker,
					});
					continue;
				}
				const ours = join(scratch, `${entry.id}.ours`);
				const baseFile = join(scratch, `${entry.id}.base`);
				const theirs = join(scratch, `${entry.id}.theirs`);
				try {
					writeFileSync(ours, current);
					writeFileSync(baseFile, base);
					writeFileSync(theirs, readPendingContent(entry));
				} catch {
					const next = bumpAttempts(IO_ROOT, entry);
					recordOutcome(IO_ROOT, next, "merge-error", "merge scratch files could not be written");
					continue;
				}
				const r = spawnSync("git", ["merge-file", "-p", ours, baseFile, theirs], {
					encoding: "utf8",
					timeout: 15000,
				});
				// merge-file: 0 clean; >=1 the NUMBER of conflicts; <0 an error.
				if (r.status === 0 && typeof r.stdout === "string") {
					if (atomicReplace(path, r.stdout)) {
						dropPending(IO_ROOT, entry);
						recordOutcome(IO_ROOT, entry, "merged", "merged into the current file");
						const after = captureForVersion(path, SIZE_CAP);
						// Recorded as UNTRUSTED: this worker did not write the merged content and has
						// not seen it, so its next write to this path must re-read first rather than
						// overwrite a peer's merged change.
						if (after) registry.record(path, after.facts, false, false);
						hookLog("io-guard", "park-merged", {
							worker,
							path,
							id: entry.id,
							writer: entry.worker,
						});
						if (entry.worker !== worker)
							messages.push(
								`io-guard: parked change ${entry.id} by ${entry.worker} was MERGED into ${path}; re-read ${path} in full before any whole-file write, because the merged content is not trusted in this session yet.`,
							);
					} else {
						const next = bumpAttempts(IO_ROOT, entry);
						recordOutcome(IO_ROOT, next, "merge-error", "atomic replace failed");
						hookLog("io-guard", "park-merge-error", {
							worker,
							path,
							id: entry.id,
							writer: entry.worker,
							status: "replace-failed",
						});
					}
				} else if (r.status !== null && r.status > 0) {
					// A real conflict: keep the proposal and report it.
					const next = bumpAttempts(IO_ROOT, entry);
					recordOutcome(IO_ROOT, next, "conflict", `${r.status} conflict(s)`);
					hookLog("io-guard", "park-conflict", {
						worker,
						path,
						id: entry.id,
						writer: entry.worker,
						conflicts: r.status,
					});
					if (entry.worker !== worker)
						messages.push(
							`io-guard: parked change ${entry.id} by ${entry.worker} CONFLICTED with ${path} and remains PARKED (attempts=${next.attempts}/${MAX_MERGE_ATTEMPTS}); re-read and re-apply it if still needed.`,
						);
				} else {
					const next = bumpAttempts(IO_ROOT, entry);
					recordOutcome(IO_ROOT, next, "merge-error", `git merge-file status ${r.status}`);
					hookLog("io-guard", "park-merge-error", {
						worker,
						path,
						id: entry.id,
						writer: entry.worker,
						status: r.status,
					});
				}
				for (const f of [ours, baseFile, theirs]) {
					try {
						unlinkSync(f);
					} catch {
						/* scratch is best effort */
					}
				}
			} finally {
				release(acquired.lock);
			}
		}
		return messages;
	}

	// ── residue: what changed without this worker seeing it ──────────────────
	pi.on("session_shutdown", () => {
		try {
			releaseAll();
			const me = identity.get();
			if (!me) return;
			const claim = readClaim(IO_ROOT, me.worker);
			const globs = absoluteGlobs(claim?.owns ?? me.owns, process.cwd());
			let unexplained = 0;
			for (const rec of registry.all()) {
				if (!pathInScope(rec.path, globs)) continue;
				const now = captureForVersion(rec.path, SIZE_CAP);
				if (!now) {
					if (!existsSync(rec.path)) {
						unexplained++;
						hookLog("io-guard", "residue-missing", { worker: me.worker, path: rec.path });
					}
					continue;
				}
				if (now.facts.hash !== rec.hash) {
					unexplained++;
					hookLog("io-guard", "residue-changed", {
						worker: me.worker,
						path: rec.path,
						was: rec.hash.slice(0, 8),
						now: now.facts.hash.slice(0, 8),
					});
				}
			}
			hookLog("io-guard", "residue-summary", {
				worker: me.worker,
				recorded: registry.size(),
				unexplained,
			});
		} catch {
			/* shutdown must not throw */
		}
	});

	// ── foreman side: inspection and the atomic reclaim ──────────────────────
	if (process.env.PI_SUBAGENT_CHILD !== "1") {
		pi.registerTool({
			name: "io_status",
			label: "IO status",
			description:
				"Inspect the crew's IO state: claims with their generations, current lock holders, parked writes and their recorded outcomes (merged, conflicted, escalated, expired). Also performs the atomic reclaim of a claim, which withdraws the GUARD's side of it: the generation moves, so a process still running under that name has its next write refused. Reclaim is NOT an ownership release — the hire-time overlap check reads the roster, so paths owned by a worker whose run is gone become writable again through fleet (retire, or the pass that clears a run the reboot destroyed), not from here.",
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("inspect"),
					Type.Literal("reclaim"),
					Type.Literal("reap"),
				]),
				worker: Type.Optional(
					Type.String({
						description:
							"reclaim: the worker whose claim to withdraw. inspect: optional, to narrow the output.",
					}),
				),
				generation: Type.Optional(
					Type.Number({
						description:
							"reclaim: the generation you believe is current. The reclaim fails if it has moved.",
					}),
				),
				maxAgeHours: Type.Optional(
					Type.Number({
						description:
							"reap: reclaim state untouched for this many hours (default 168) and enforce the build cap of 8 roots / 80 GiB oldest first, keeping live workers' roots.",
					}),
				),
			}),
			async execute(_id: string, params: Record<string, unknown>) {
				const action = String(params.action);
				if (action === "reclaim") {
					const worker = typeof params.worker === "string" ? params.worker : "";
					if (!worker)
						return {
							content: [{ type: "text" as const, text: "reclaim needs a worker name." }],
							isError: true,
							details: {},
						};
					const gen =
						typeof params.generation === "number"
							? params.generation
							: readClaim(IO_ROOT, worker)?.generation;
					if (typeof gen !== "number")
						return {
							content: [{ type: "text" as const, text: `no claim record for '${worker}'.` }],
							isError: true,
							details: {},
						};
					const res = reclaimClaim(IO_ROOT, worker, gen);
					return {
						content: [
							{
								type: "text" as const,
								text: res.ok
									? `reclaimed '${worker}': generation ${gen} → ${res.generation}. Its next write will be refused. This did NOT release ownership — the overlap check reads the roster, so use fleet retire to free the paths.`
									: `reclaim refused: ${res.reason}. Re-run inspect to see the current generation.`,
							},
						],
						details: {},
					};
				}
				if (action === "reap") {
					const hours =
						typeof params.maxAgeHours === "number" && params.maxAgeHours > 0
							? params.maxAgeHours
							: 168;
					const r = reap(IO_ROOT, Math.round(hours * 3600 * 1000));
					return {
						content: [
							{
								type: "text" as const,
								text: `reaped state untouched for ${hours}h: ${r.spoolBodies} spool bodies, ${r.buildRoots} build roots, ${r.pendingEntries} parked proposals, ${r.scratchDirs} scratch dirs, ${r.outcomes} park outcomes, ${(r.bytesFreed / 1048576).toFixed(1)} MB.`,
							},
						],
						details: {},
					};
				}
				const claimsDir = join(IO_ROOT, "claims");
				const claims: string[] = [];
				try {
					const { readdirSync } = await import("node:fs");
					for (const f of readdirSync(claimsDir)) {
						if (!f.endsWith(".json")) continue;
						const rec = readClaim(IO_ROOT, f.replace(/\.json$/, ""));
						if (rec)
							claims.push(
								`${rec.worker} gen=${rec.generation} scope=${rec.scope} owns=[${rec.owns.join(", ")}]${rec.reclaimedAt ? " RECLAIMED" : ""}`,
							);
					}
				} catch {
					/* no claims yet */
				}
				const pending = listAllPending(IO_ROOT).map(
					(e) => `${e.id} ${e.path} by ${e.worker} attempts=${e.attempts}`,
				);
				const outcomes = listAllOutcomes(IO_ROOT);
				const outcomeLines = outcomes
					.slice(-50)
					.map(
						(o) =>
							`${o.id} ${o.status.toUpperCase()} ${o.path} by ${o.worker} attempts=${o.attempts}${o.notifiedAt ? " seen" : " unseen"}${o.detail ? ` (${o.detail})` : ""}`,
					);
				// Holders are read from their sidecars and judged alive or dead, because the
				// kernel lock is released by the holder's death while the sidecar lingers.
				const holders: string[] = [];
				try {
					const { readdirSync } = await import("node:fs");
					for (const f of readdirSync(join(IO_ROOT, "locks"))) {
						if (!f.endsWith(".json")) continue;
						try {
							const rec = JSON.parse(
								await import("node:fs").then((m) =>
									m.readFileSync(join(IO_ROOT, "locks", f), "utf8"),
								),
							) as {
								worker?: string;
								pid?: number;
								since?: number;
							};
							const alive = typeof rec.pid === "number" && existsSync(`/proc/${rec.pid}`);
							const age = rec.since ? `${Math.round((Date.now() - rec.since) / 1000)}s` : "unknown";
							holders.push(
								`${rec.worker ?? "?"} pid=${rec.pid ?? "?"} ${alive ? "ALIVE" : "dead (its lock is already free)"} held ${age}`,
							);
						} catch {
							/* unreadable sidecar: skip it */
						}
					}
				} catch {
					/* no locks yet */
				}
				const text = [
					`claims (${claims.length || "none"}):`,
					...claims.map((c) => `  ${c}`),
					`lock holders (${holders.length || "none"}):`,
					...holders.map((h) => `  ${h}`),
					`parked writes (${pending.length || "none"}):`,
					...pending.map((p) => `  ${p}`),
					`parked write outcomes (${outcomes.length || "none"}):`,
					...outcomeLines.map((o) => `  ${o}`),
				].join("\n");
				return { content: [{ type: "text" as const, text }], details: {} };
			},
		});
	}
}
