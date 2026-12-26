/**
 * fleet/supervisor — the READ side of pi-subagents' supervisor channel.
 *
 * A worker that needs a decision writes a request into its run's channel directory and
 * waits for the answer; the foreman answers it through `subagent_reply`. That
 * request is the only evidence on this machine that a decision exists, so a claim is
 * extended only against one, and the request is what names the run the decision was made
 * for.
 *
 * The layout belongs to pi-subagents: `<temp root>/supervisor-channels/<run>-<agent>-
 * <childIndex>/{requests,replies}`. This module reads it and never writes it — the
 * reply is pi-subagents' to record, and a second writer of that channel would race it.
 *
 * pi-subagents deletes a request file when a reply lands, and its reply archive keeps
 * only the request id, timestamp and message. A validated approval is therefore
 * snapshotted into fleet's own store before a `subagent_reply` consumes the request, so
 * a widen running after (or beside) the reply still has the full request and its
 * approval semantics. The snapshot belongs to fleet, never to pi-subagents' channel.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REQUEST_TYPE = "subagent.supervisor.request";
const REPLY_TYPE = "subagent.supervisor.reply";
/** The reasons that carry a decision. A progress update is a report, and an approval
 *  is never inferred from one. */
const APPROVAL_REASONS = ["need_decision", "interview_request"];
const SNAPSHOT_VERSION = 1;

export interface SupervisorRequest {
	id: string;
	runId: string;
	reason: string;
	message: string;
	expectsReply: boolean;
	expiresAt?: number;
	createdAt?: number;
	agent?: string;
	childIndex?: number;
	childTarget?: string;
}

export interface ApprovalEvidence {
	request: SupervisorRequest;
	source: "request" | "snapshot";
	channelDir?: string;
}

export type ApprovalResult = ({ ok: true } & ApprovalEvidence) | { ok: false; message: string };

export interface ApprovalSnapshot {
	version: number;
	worker?: string;
	capturedAt: number;
	channelDir?: string;
	request: SupervisorRequest;
}

/** The roots pi-subagents may hold channels under, in its own order of precedence. */
export function supervisorChannelRoots(): string[] {
	const roots: string[] = [];
	const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
	if (configured) roots.push(join(configured, "supervisor-channels"));
	const uid = process.getuid?.() ?? 0;
	roots.push(join(tmpdir(), `pi-subagents-uid-${uid}`, "supervisor-channels"));
	return roots;
}

/** A channel segment exactly as pi-subagents writes it. */
function segment(value: string): string {
	return (
		value
			.trim()
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "unknown"
	);
}

/** fleet's own store for validated approval evidence (never pi-subagents' channel). */
export function approvalStoreDir(): string {
	return join(process.env.HOME ?? "/root", ".local/pi/foreman/supervisor-approvals");
}

export function approvalSnapshotPath(requestId: string): string {
	return join(approvalStoreDir(), `${segment(requestId)}.json`);
}

function lineageOf(runIds: (string | null | undefined)[]): string[] {
	const out: string[] = [];
	for (const id of runIds) {
		if (typeof id === "string" && id.trim() && !out.includes(id)) out.push(id);
	}
	return out;
}

interface ChannelMatch {
	runId: string;
	dir: string;
	name: string;
}

/**
 * A run's channel directories, or none. The dir name carries the run id AND the
 * agent and child index the roster does not track, so the run id is matched as a
 * prefix rather than reconstructed; the shape after it must be `<agent>-<index>`.
 * Longest run id first so a newer id that shares a prefix with an older one wins.
 */
export function findChannelDirs(runIds: (string | null | undefined)[]): ChannelMatch[] {
	const lineage = lineageOf(runIds).sort((a, b) => segment(b).length - segment(a).length);
	const matches: ChannelMatch[] = [];
	for (const root of supervisorChannelRoots()) {
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue; // no channel root on this machine yet
		}
		for (const entry of entries) {
			if (entry.includes("/") || entry.includes("\\")) continue;
			for (const runId of lineage) {
				const prefix = `${segment(runId)}-`;
				if (!entry.startsWith(prefix)) continue;
				const rest = entry.slice(prefix.length);
				if (!/^[A-Za-z0-9._-]+-\d+$/.test(rest)) continue;
				matches.push({ runId, dir: join(root, entry), name: entry });
				break;
			}
		}
	}
	return matches;
}

/** A run's channel directory, or null. Kept for callers that address one run. */
export function findChannelDir(runId: string): string | null {
	return findChannelDirs([runId])[0]?.dir ?? null;
}

function rawAliases(parsed: Record<string, unknown>, channelName?: string): string[] {
	const out: string[] = [];
	const push = (v: unknown): void => {
		if (typeof v === "string" && v.trim()) out.push(v.trim().toLowerCase());
	};
	push(parsed.id);
	push(parsed.childTarget);
	push(parsed.agent);
	push(parsed.label);
	push(parsed.handle);
	push(parsed.runId);
	if (channelName) push(channelName);
	return [...new Set(out)];
}

function cleanHandle(value: string): string {
	return value
		.trim()
		.replace(/^[`'"]+/, "")
		.replace(/[`'"]+$/, "")
		.trim();
}

function matchesHandle(
	parsed: Record<string, unknown>,
	channelName: string | undefined,
	handle: string,
): boolean {
	const h = handle.trim().toLowerCase();
	if (!h) return false;
	const aliases = rawAliases(parsed, channelName);
	if (aliases.some((a) => a === h)) return true;
	const id = typeof parsed.id === "string" ? parsed.id.toLowerCase() : "";
	return id.length >= 4 && id.startsWith(h);
}

function parseRequest(
	parsed: Record<string, unknown>,
	input: {
		lineage: string[];
		channelDir?: string;
		channelName?: string;
		now: number;
		source: string;
	},
): ApprovalResult {
	const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
	const display = id || "(unidentified)";
	if (parsed.type !== REQUEST_TYPE) {
		return {
			ok: false,
			message: `'${display}' is not a supervisor request in ${input.source === "snapshot" ? "fleet's approval snapshot store" : "the supervisor channel"} — its record type does not name a supervisor request.`,
		};
	}
	if (!id) return { ok: false, message: "a supervisor request has no id." };
	const runId = typeof parsed.runId === "string" ? parsed.runId.trim() : "";
	if (!runId) return { ok: false, message: `supervisor request '${id}' names no run.` };
	if (!input.lineage.includes(runId)) {
		return {
			ok: false,
			message: `'${id}' belongs to run ${runId}, not this worker's run lineage (${input.lineage.join(", ") || "none"}) — the request and the worker must be the same run.`,
		};
	}
	// A request file lives directly under `<channel>/requests/<id>.json`; a request
	// read from a channel must match that channel's own `<run>-<agent>-<index>` shape.
	if (input.channelDir && input.channelName) {
		const prefix = `${segment(runId)}-`;
		if (!input.channelName.startsWith(prefix)) {
			return {
				ok: false,
				message: `supervisor request '${id}' does not match its channel '${input.channelName}' — the channel shape must start with ${prefix}.`,
			};
		}
		const rest = input.channelName.slice(prefix.length);
		if (!/^[A-Za-z0-9._-]+-\d+$/.test(rest)) {
			return {
				ok: false,
				message: `supervisor channel '${input.channelName}' is not the <run>-<agent>-<childIndex> shape pi-subagents writes.`,
			};
		}
		const agent = typeof parsed.agent === "string" ? parsed.agent : "";
		const childIndex = typeof parsed.childIndex === "number" ? parsed.childIndex : null;
		if (agent && childIndex !== null) {
			const expected = `${segment(runId)}-${segment(agent)}-${childIndex}`;
			if (input.channelName !== expected) {
				return {
					ok: false,
					message: `supervisor channel '${input.channelName}' does not match request '${id}' (${expected}).`,
				};
			}
		}
	}
	const reason = typeof parsed.reason === "string" ? parsed.reason : "";
	const expectsReply = parsed.expectsReply === true;
	if (!expectsReply || !APPROVAL_REASONS.includes(reason)) {
		return {
			ok: false,
			message: `'${id}' is a ${reason || "unlabelled"} request, not a decision waiting on the foreman — only need_decision and interview_request authorise a claim.`,
		};
	}
	let expiresAt: number | undefined;
	if (parsed.expiresAt !== undefined) {
		if (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt)) {
			return { ok: false, message: `supervisor request '${id}' has an unreadable expiry.` };
		}
		expiresAt = parsed.expiresAt;
		if (expiresAt < input.now) {
			return {
				ok: false,
				message: `'${id}' expired at ${new Date(expiresAt).toISOString()} — the run stopped waiting for it, so answering it now decides nothing.`,
			};
		}
	}
	const request: SupervisorRequest = {
		id,
		runId,
		reason,
		message: typeof parsed.message === "string" ? parsed.message : "",
		expectsReply: true,
		...(expiresAt !== undefined ? { expiresAt } : {}),
		...(typeof parsed.createdAt === "number" ? { createdAt: parsed.createdAt } : {}),
		...(typeof parsed.agent === "string" ? { agent: parsed.agent } : {}),
		...(typeof parsed.childIndex === "number" ? { childIndex: parsed.childIndex } : {}),
		...(typeof parsed.childTarget === "string" ? { childTarget: parsed.childTarget } : {}),
	};
	return {
		ok: true,
		request,
		source: input.source === "snapshot" ? "snapshot" : "request",
		...(input.channelDir ? { channelDir: input.channelDir } : {}),
	};
}

interface LiveCandidate {
	file: string;
	channelDir: string;
	channelName: string;
	parsed: Record<string, unknown>;
}

function liveCandidates(runIds: string[]): LiveCandidate[] {
	const out: LiveCandidate[] = [];
	for (const channel of findChannelDirs(runIds)) {
		let entries: string[];
		try {
			entries = readdirSync(join(channel.dir, "requests"));
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const file = join(channel.dir, "requests", entry);
			try {
				const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
				const parsed = raw as Record<string, unknown>;
				out.push({
					file,
					channelDir: channel.dir,
					channelName: channel.name,
					parsed,
				});
			} catch {}
		}
	}
	return out;
}

interface SnapshotCandidate {
	file: string;
	parsed: Record<string, unknown>;
	channelDir?: string;
	channelName?: string;
}

function snapshotCandidates(): SnapshotCandidate[] {
	const dir = approvalStoreDir();
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const out: SnapshotCandidate[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const file = join(dir, entry);
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ApprovalSnapshot>;
			if (!raw || typeof raw !== "object" || !raw.request || typeof raw.request !== "object")
				continue;
			const req = {
				...(raw.request as unknown as Record<string, unknown>),
				type: REQUEST_TYPE,
			};
			const channelDir = typeof raw.channelDir === "string" ? raw.channelDir : undefined;
			out.push({
				file,
				parsed: req,
				...(channelDir ? { channelDir, channelName: channelDir.split("/").pop() } : {}),
			});
		} catch {
			/* an unreadable snapshot authorises nothing */
		}
	}
	return out;
}

function labelMatches(
	query: { labels?: string[] },
	parsed: Record<string, unknown>,
	channelName: string | undefined,
): boolean {
	const labels = (query.labels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);
	if (labels.length === 0) return false;
	const aliases = rawAliases(parsed, channelName);
	return labels.some((l) => aliases.includes(l));
}

function resolveFromCandidates(input: {
	lineage: string[];
	handle: string;
	labels?: string[];
	now: number;
	source: "request" | "snapshot";
	candidates: Array<{
		parsed: Record<string, unknown>;
		channelDir?: string;
		channelName?: string;
	}>;
}): ApprovalResult | null {
	const handle = cleanHandle(input.handle);
	if (!handle)
		return {
			ok: false,
			message: "widen needs requestId — the handle of the worker's supervisor request.",
		};
	const h = handle.toLowerCase();
	const exact = input.candidates.filter((c) => {
		const id = typeof c.parsed.id === "string" ? c.parsed.id.toLowerCase() : "";
		return id === h;
	});
	if (exact.length > 0) {
		const results = exact.map((c) =>
			parseRequest(c.parsed, {
				lineage: input.lineage,
				channelDir: c.channelDir,
				channelName: c.channelName,
				now: input.now,
				source: input.source,
			}),
		);
		const ok = results.find((r) => r.ok);
		return ok ?? results[0];
	}
	const labelHandle = (input.labels ?? []).some((l) => l.trim().toLowerCase() === h);
	const aliasMatches = input.candidates.filter(
		(c) =>
			labelHandle ||
			matchesHandle(c.parsed, c.channelName, handle) ||
			labelMatches(input, c.parsed, c.channelName),
	);
	if (aliasMatches.length === 0) return null;
	const valid: ApprovalEvidence[] = [];
	const errors: string[] = [];
	for (const c of aliasMatches) {
		const res = parseRequest(c.parsed, {
			lineage: input.lineage,
			channelDir: c.channelDir,
			channelName: c.channelName,
			now: input.now,
			source: input.source,
		});
		if (res.ok) valid.push(res);
		else errors.push(res.message);
	}
	if (valid.length === 1) return { ok: true, ...valid[0] };
	if (valid.length > 1) {
		return {
			ok: false,
			message: `'${handle}' matches ${valid.length} supervisor requests (${valid.map((v) => v.request.id).join(", ")}) — pass the exact request id so the approval is unambiguous.`,
		};
	}
	return { ok: false, message: errors[0] ?? `no supervisor request matches '${handle}'.` };
}

/**
 * Resolve a approval by exact request id, or by an unambiguous alias, channel
 * handle or worker label, across the worker's own run lineage (including prior run
 * ids after a resume or adoption). A live request wins; a validated snapshot in
 * fleet's store answers after pi-subagents has consumed the request.
 */
export function resolveApproval(query: {
	runIds: (string | null | undefined)[];
	handle: string;
	labels?: string[];
	now?: number;
}): ApprovalResult {
	const lineage = lineageOf(query.runIds);
	if (lineage.length === 0) {
		return {
			ok: false,
			message: "no run lineage is recorded for this worker, so no supervisor channel can be found.",
		};
	}
	const now = query.now ?? Date.now();
	const handle = cleanHandle(query.handle);
	const live = liveCandidates(lineage).map((c) => ({
		parsed: c.parsed,
		channelDir: c.channelDir,
		channelName: c.channelName,
	}));
	if (live.length > 0) {
		const fromLive = resolveFromCandidates({
			lineage,
			handle,
			labels: query.labels,
			now,
			source: "request",
			candidates: live,
		});
		if (fromLive) return fromLive;
	}
	const snapshots = snapshotCandidates();
	if (snapshots.length > 0) {
		const fromSnap = resolveFromCandidates({
			lineage,
			handle,
			labels: query.labels,
			now,
			source: "snapshot",
			candidates: snapshots,
		});
		if (fromSnap) return fromSnap;
	}
	const channels = findChannelDirs(lineage);
	if (channels.length === 0) {
		return {
			ok: false,
			message: `no supervisor channel for run ${lineage[0]} — this run has asked nothing, so there is no decision to act on.`,
		};
	}
	// A bare reply archive proves a request was answered, but carries neither reason,
	// run id nor expiry; it is reported by name rather than treated as an approval.
	const replies = findReplyArchive(lineage, handle);
	if (replies) {
		return {
			ok: false,
			message: `supervisor request '${handle}' was already answered (${replies}), and no validated approval snapshot was retained for it — pass the exact request id from the notice before the reply consumes it, so the approval semantics can be checked.`,
		};
	}
	return {
		ok: false,
		message: `no supervisor request '${handle}' in the worker's channels (${channels.map((c) => c.dir).join(", ")}) — an approval that is not on the channel or in fleet's validated snapshot store does not exist.`,
	};
}

function findReplyArchive(lineage: string[], handle: string): string | null {
	const h = handle.trim().toLowerCase();
	if (!h) return null;
	for (const channel of findChannelDirs(lineage)) {
		let entries: string[];
		try {
			entries = readdirSync(join(channel.dir, "replies"));
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const file = join(channel.dir, "replies", entry);
			try {
				const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
				if (parsed.type !== REPLY_TYPE) continue;
				const id = typeof parsed.requestId === "string" ? parsed.requestId : "";
				if (!id) continue;
				if (id.toLowerCase() === h || (h.length >= 4 && id.toLowerCase().startsWith(h)))
					return file;
			} catch {
				/* unreadable reply archive proves nothing */
			}
		}
	}
	return null;
}

/**
 * Read and validate a request by exact id or alias for one run lineage. Kept as the
 * narrow entry point for a single run; `resolveApproval` is the general form.
 */
export function approvalFor(
	runId: string,
	requestId: string,
	now = Date.now(),
):
	| { ok: true; request: SupervisorRequest; source?: "request" | "snapshot"; channelDir?: string }
	| { ok: false; message: string } {
	const channel = findChannelDir(runId);
	const handle = cleanHandle(requestId);
	const direct = channel
		? liveCandidates([runId]).find(
				(c) =>
					c.channelDir === channel &&
					(typeof c.parsed.id === "string" ? c.parsed.id : "") === handle,
			)
		: undefined;
	if (direct) {
		const res = parseRequest(direct.parsed, {
			lineage: [runId],
			channelDir: direct.channelDir,
			channelName: direct.channelName,
			now,
			source: "request",
		});
		return res;
	}
	const resolved = resolveApproval({ runIds: [runId], handle, now });
	if (resolved.ok) return resolved;
	if (
		channel === null &&
		findChannelDirs([runId]).length === 0 &&
		!repliesOrSnapshots(runId, handle)
	) {
		return {
			ok: false,
			message: `no supervisor channel for run ${runId} — this run has asked nothing, so there is no decision to act on.`,
		};
	}
	return resolved;
}

function repliesOrSnapshots(runId: string, handle: string): boolean {
	if (snapshotCandidates().some((c) => matchesHandle(c.parsed, c.channelName, handle))) return true;
	return findReplyArchive([runId], handle) !== null;
}

function writeSnapshot(
	request: SupervisorRequest,
	input: { worker?: string; channelDir?: string },
): void {
	const dir = approvalStoreDir();
	mkdirSync(dir, { recursive: true });
	const dest = approvalSnapshotPath(request.id);
	const tmp = `${dest}.tmp-${process.pid}`;
	const snap: ApprovalSnapshot = {
		version: SNAPSHOT_VERSION,
		...(input.worker ? { worker: input.worker } : {}),
		capturedAt: Date.now(),
		...(input.channelDir ? { channelDir: input.channelDir } : {}),
		request: {
			id: request.id,
			runId: request.runId,
			reason: request.reason,
			message: request.message,
			expectsReply: request.expectsReply,
			...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
			...(request.createdAt !== undefined ? { createdAt: request.createdAt } : {}),
			...(request.agent !== undefined ? { agent: request.agent } : {}),
			...(request.childIndex !== undefined ? { childIndex: request.childIndex } : {}),
			...(request.childTarget !== undefined ? { childTarget: request.childTarget } : {}),
		},
	};
	writeFileSync(tmp, `${JSON.stringify(snap, null, 2)}\n`);
	renameSync(tmp, dest);
}

/** Retain one already-validated approval in fleet's own store. Never throws. */
export function rememberApproval(
	evidence: ApprovalEvidence,
	input: { worker?: string } = {},
): boolean {
	try {
		writeSnapshot(evidence.request, {
			worker: input.worker,
			channelDir: evidence.channelDir,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Snapshot every validated live approval request for a worker's run lineage. Called
 * before a `subagent_reply` executes (pi deletes the request as it writes the reply),
 * so a widen racing with or following the reply still resolves the approval.
 */
export function snapshotLiveApprovals(input: {
	runIds: (string | null | undefined)[];
	worker?: string;
	now?: number;
}): number {
	const lineage = lineageOf(input.runIds);
	if (lineage.length === 0) return 0;
	const now = input.now ?? Date.now();
	let saved = 0;
	for (const candidate of liveCandidates(lineage)) {
		const res = parseRequest(candidate.parsed, {
			lineage,
			channelDir: candidate.channelDir,
			channelName: candidate.channelName,
			now,
			source: "request",
		});
		if (!res.ok) continue;
		try {
			writeSnapshot(res.request, {
				worker: input.worker,
				channelDir: candidate.channelDir,
			});
			saved += 1;
		} catch {
			/* snapshot best-effort; the live request still answers a widen now */
		}
	}
	return saved;
}

/** Snapshot all validated approvals for a crew before a reply consumes any. */
export function snapshotReplyApprovals(input: {
	crew: Array<{ name: string; runIds: (string | null | undefined)[] }>;
	now?: number;
}): number {
	let saved = 0;
	for (const worker of input.crew) {
		saved += snapshotLiveApprovals({
			runIds: worker.runIds,
			worker: worker.name,
			now: input.now,
		});
	}
	return saved;
}
