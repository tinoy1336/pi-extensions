/**
 * fleet/supervisor — the READ side of pi-subagents' supervisor channel.
 *
 * A worker that needs a decision writes a request into its run's channel directory and
 * waits for the answer; the foreman answers it through `subagent_supervisor`. That
 * request is the only evidence on this machine that a decision exists, so a claim is
 * extended only against one, and the request is what names the run the decision was made
 * for.
 *
 * The layout belongs to pi-subagents: `<temp root>/supervisor-channels/<run>-<agent>-
 * <childIndex>/{requests,replies}`. This module reads it and never writes it — the
 * reply is pi-subagents' to record, and a second writer of that channel would race it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REQUEST_TYPE = "subagent.supervisor.request";
/** The reasons that carry a decision. A progress update is a report, and an approval
 *  is never inferred from one. */
const APPROVAL_REASONS = ["need_decision", "interview_request"];

export interface SupervisorRequest {
	id: string;
	runId: string;
	reason: string;
	message: string;
	expectsReply: boolean;
	expiresAt?: number;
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

/**
 * A run's channel directory, or null. The dir name carries the run id AND the agent and
 * child index the roster does not track, so the run id is matched as a prefix rather
 * than reconstructed.
 */
export function findChannelDir(runId: string): string | null {
	const prefix = `${segment(runId)}-`;
	for (const root of supervisorChannelRoots()) {
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue; // no channel root on this machine yet
		}
		for (const entry of entries) if (entry.startsWith(prefix)) return join(root, entry);
	}
	return null;
}

/**
 * The approval a claim extension rests on: a request that run wrote, that asks for a
 * decision, and that has not expired. A request answered already still qualifies — the
 * foreman may extend the claim before or after it replies, and both orderings mean the
 * same thing. The reply is not read, because its absence a moment before the reply lands
 * says nothing about the decision.
 */
export function approvalFor(
	runId: string,
	requestId: string,
	now = Date.now(),
): { ok: true; request: SupervisorRequest } | { ok: false; message: string } {
	const channelDir = findChannelDir(runId);
	if (channelDir === null) {
		return {
			ok: false,
			message: `no supervisor channel for run ${runId} — this run has asked nothing, so there is no decision to act on.`,
		};
	}
	let raw: string;
	try {
		raw = readFileSync(join(channelDir, "requests", `${segment(requestId)}.json`), "utf8");
	} catch {
		return {
			ok: false,
			message: `no supervisor request '${requestId}' in ${channelDir}/requests — an approval that is not on the channel does not exist.`,
		};
	}
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return { ok: false, message: `supervisor request '${requestId}' cannot be read.` };
	}
	if (parsed.type !== REQUEST_TYPE || parsed.id !== requestId || parsed.runId !== runId) {
		return {
			ok: false,
			message: `'${requestId}' is not ${runId}'s supervisor request — the request and the worker must be the same run.`,
		};
	}
	const request: SupervisorRequest = {
		id: requestId,
		runId,
		reason: typeof parsed.reason === "string" ? parsed.reason : "",
		message: typeof parsed.message === "string" ? parsed.message : "",
		expectsReply: parsed.expectsReply === true,
		...(typeof parsed.expiresAt === "number" ? { expiresAt: parsed.expiresAt } : {}),
	};
	if (!request.expectsReply || !APPROVAL_REASONS.includes(request.reason)) {
		return {
			ok: false,
			message: `'${requestId}' is a ${request.reason || "unlabelled"} request, not a decision waiting on the foreman — only need_decision and interview_request authorise a claim.`,
		};
	}
	if (request.expiresAt !== undefined && request.expiresAt < now) {
		return {
			ok: false,
			message: `'${requestId}' expired at ${new Date(request.expiresAt).toISOString()} — the run stopped waiting for it, so answering it now decides nothing.`,
		};
	}
	return { ok: true, request };
}
