/**
 * supervisor.probe — checks for the supervisor channel read side and the foreman
 * tool set's reply/status tools.
 *
 * Run: `node --experimental-strip-types supervisor.probe.ts` from `packages/fleet`.
 * Uses a scratch PI_SUBAGENTS_TEMP_ROOT and HOME so no live channel or mode file is
 * touched.
 */
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	approvalFor,
	approvalSnapshotPath,
	resolveApproval,
	snapshotLiveApprovals,
	snapshotReplyApprovals,
} from "./supervisor.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-supervisor-probe-"));
process.env.HOME = join(scratch, "home");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });

let failures = 0;
let checks = 0;
function check(name: string, condition: boolean, detail = ""): void {
	checks += 1;
	if (condition) {
		console.log(`  ok    ${name}${detail ? ` — ${detail}` : ""}`);
		return;
	}
	failures += 1;
	console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
	const channelDir = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-1-worker-0",
	);
	const requests = join(channelDir, "requests");
	mkdirSync(requests, { recursive: true });
	writeFileSync(
		join(requests, "req-ok.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-ok",
			runId: "run-1",
			reason: "need_decision",
			message: "may I widen?",
			expectsReply: true,
			expiresAt: 2_000,
		}),
	);
	writeFileSync(
		join(requests, "req-old.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-old",
			runId: "run-1",
			reason: "need_decision",
			message: "expired",
			expectsReply: true,
			expiresAt: 1_000,
		}),
	);
	writeFileSync(
		join(requests, "req-progress.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-progress",
			runId: "run-1",
			reason: "progress_update",
			message: "update",
			expectsReply: false,
		}),
	);
	const ok = approvalFor("run-1", "req-ok", 1_500);
	check("approvalFor reads a live decision request", ok.ok && ok.request.id === "req-ok");
	const expired = approvalFor("run-1", "req-old", 1_500);
	check("approvalFor refuses an expired request", !expired.ok);
	const wrongRun = approvalFor("run-2", "req-ok", 1_500);
	check("approvalFor refuses a request from another run", !wrongRun.ok);
	const progress = approvalFor("run-1", "req-progress", 1_500);
	check("approvalFor refuses a progress update", !progress.ok);

	// ── aliases, printed labels, prior run lineage and reply snapshots ──────────
	const labelChannel = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-2-worker-0",
	);
	mkdirSync(join(labelChannel, "requests"), { recursive: true });
	mkdirSync(join(labelChannel, "replies"), { recursive: true });
	const labelRequest = join(labelChannel, "requests", "req-human.json");
	writeFileSync(
		labelRequest,
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-human",
			runId: "run-2",
			agent: "worker",
			childIndex: 0,
			childTarget: "subagent-worker-run-2-1",
			reason: "interview_request",
			message: "choose a scope",
			expectsReply: true,
			expiresAt: 5_000,
		}),
	);
	const byLabel = resolveApproval({
		runIds: ["run-new", "run-2"],
		handle: "dora-files-tests-2",
		labels: ["dora-files-tests-2"],
		now: 1_500,
	});
	check(
		"a printed human label resolves the worker's request",
		byLabel.ok && byLabel.request.id === "req-human",
	);
	const byHandle = resolveApproval({
		runIds: ["run-new", "run-2"],
		handle: "subagent-worker-run-2-1",
		labels: ["dora-files-tests-2"],
		now: 1_500,
	});
	check(
		"a reply/channel handle resolves the request",
		byHandle.ok && byHandle.request.id === "req-human",
	);
	const byPrefix = resolveApproval({
		runIds: ["run-new", "run-2"],
		handle: "req-hu",
		now: 1_500,
	});
	check(
		"a unique id prefix resolves the request",
		byPrefix.ok && byPrefix.request.id === "req-human",
	);

	const saved = snapshotLiveApprovals({
		runIds: ["run-new", "run-2"],
		worker: "dora-files-tests-2",
		now: 1_500,
	});
	check("snapshotLiveApprovals retains validated evidence", saved === 1, String(saved));
	unlinkSync(labelRequest); // pi-subagents delete the request when subagent_reply writes the reply
	const afterReply = resolveApproval({
		runIds: ["run-new", "run-2"],
		handle: "dora-files-tests-2",
		labels: ["dora-files-tests-2"],
		now: 1_600,
	});
	check(
		"widen still resolves the approval after the reply consumed the request",
		afterReply.ok && afterReply.request.id === "req-human" && afterReply.source === "snapshot",
	);
	const expiredSnapshot = resolveApproval({
		runIds: ["run-new", "run-2"],
		handle: "req-human",
		now: 9_000,
	});
	check(
		"a snapshot past its request expiry is refused",
		!expiredSnapshot.ok && /expired/.test(expiredSnapshot.message),
	);

	// Snapshot a reply's pending request before pi-subagents consumes it.
	const replyChannel = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-3-worker-0",
	);
	mkdirSync(join(replyChannel, "requests"), { recursive: true });
	writeFileSync(
		join(replyChannel, "requests", "req-reply.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-reply",
			runId: "run-3",
			reason: "need_decision",
			message: "may I touch the shared file?",
			expectsReply: true,
			expiresAt: 5_000,
		}),
	);
	const snapReply = snapshotReplyApprovals({
		crew: [{ name: "eve", runIds: ["run-3"] }],
		now: 1_500,
	});
	check("snapshotReplyApprovals snapshots the live approval before the reply", snapReply === 1);
	unlinkSync(join(replyChannel, "requests", "req-reply.json"));
	const afterToolReply = resolveApproval({
		runIds: ["run-3"],
		handle: "eve",
		labels: ["eve"],
		now: 1_600,
	});
	check(
		"a reply-snapshot approval resolves through the worker label",
		afterToolReply.ok && afterToolReply.source === "snapshot",
	);

	// Ambiguous labels, progress-only channels, foreign snapshots and bare reply archives.
	const ambigChannel = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-4-worker-0",
	);
	mkdirSync(join(ambigChannel, "requests"), { recursive: true });
	for (const id of ["req-a", "req-b"]) {
		writeFileSync(
			join(ambigChannel, "requests", `${id}.json`),
			JSON.stringify({
				type: "subagent.supervisor.request",
				id,
				runId: "run-4",
				reason: "need_decision",
				message: id,
				expectsReply: true,
				expiresAt: 5_000,
			}),
		);
	}
	const ambiguous = resolveApproval({
		runIds: ["run-4"],
		handle: "frank",
		labels: ["frank"],
		now: 1_500,
	});
	check(
		"an ambiguous worker label refuses and names the requests",
		!ambiguous.ok && ambiguous.message.includes("req-a") && ambiguous.message.includes("req-b"),
	);
	const progressOnlyChannel = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-5-worker-0",
	);
	mkdirSync(join(progressOnlyChannel, "requests"), { recursive: true });
	writeFileSync(
		join(progressOnlyChannel, "requests", "req-progress-only.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-progress-only",
			runId: "run-5",
			reason: "progress_update",
			message: "still working",
			expectsReply: false,
		}),
	);
	const progressLabel = resolveApproval({
		runIds: ["run-5"],
		handle: "grace",
		labels: ["grace"],
		now: 1_500,
	});
	check(
		"a progress-only request never approves a label",
		!progressLabel.ok && /not a decision/.test(progressLabel.message),
	);
	writeFileSync(
		approvalSnapshotPath("req-foreign"),
		JSON.stringify({
			version: 1,
			capturedAt: 1_000,
			request: {
				id: "req-foreign",
				runId: "other-run",
				reason: "need_decision",
				message: "foreign",
				expectsReply: true,
				expiresAt: 9_000,
			},
		}),
	);
	const foreign = resolveApproval({ runIds: ["run-2"], handle: "req-foreign", now: 1_500 });
	check(
		"a snapshot from a foreign run lineage is refused",
		!foreign.ok && /belongs to run other-run/.test(foreign.message),
	);
	const archiveChannel = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-6-worker-0",
	);
	mkdirSync(join(archiveChannel, "replies"), { recursive: true });
	writeFileSync(
		join(archiveChannel, "replies", "req-arch.json"),
		JSON.stringify({
			type: "subagent.supervisor.reply",
			requestId: "req-arch",
			createdAt: 1_000,
			message: "yes",
		}),
	);
	const archiveOnly = resolveApproval({ runIds: ["run-6"], handle: "req-arch", now: 1_500 });
	check(
		"a bare reply archive without validated evidence is refused by name",
		!archiveOnly.ok && /already answered/.test(archiveOnly.message),
	);

	const mode = await import("./mode.ts");
	const names = mode.FOREMAN_TOOLS as readonly string[];
	check(
		"foreman tool set includes subagent_reply and subagent_status",
		names.includes("subagent_reply") && names.includes("subagent_status"),
	);
	check(
		"foreman tool set omits the retired subagent_supervisor name",
		!names.includes("subagent_supervisor"),
	);
	const registered = [
		"fleet",
		"read",
		"image_read",
		"todo",
		"io_status",
		"write",
		"subagent_reply",
		"subagent_status",
		"ipc",
	];
	let active: string[] = ["subagent", ...registered];
	const applied = mode.activate(
		{
			getActiveTools: () => active,
			setActiveTools: (next: string[]) => {
				active = next;
			},
			getAllTools: () => registered.map((name) => ({ name })),
		},
		"probe-session",
	);
	check(
		"foreman activation keeps reply and status active",
		applied.ok && active.includes("subagent_reply") && active.includes("subagent_status"),
		JSON.stringify(active),
	);
	check(
		"foreman activation does not report the retired name missing",
		!applied.missing.includes("subagent_supervisor"),
		JSON.stringify(applied.missing),
	);

	console.log("");
	if (failures > 0) {
		console.error(`supervisor probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`supervisor probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
